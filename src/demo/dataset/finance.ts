import { BUSINESS_PROFILE } from "../../business/profile.js";
import { serviceTechnicianNote } from "../../jobnimbus/work-order-create.js";
import type { Row } from "../state.js";
import { STORIES, type JobStory } from "./jobs.js";
import {
  authored, dayOf, DEMO_ACCOUNT, DEMO_TEMPLATE_ID, fullName, jobAndContact, jobOf, jobRef, owners, round2, salesRep, statusOf, sum, userOf,
  type BuildContext, type When,
} from "./shared.js";

/**
 * Finance records of the demo account, derived from the job stories so the
 * numbers and dates agree with each job's history: an estimate is sent the
 * day the job moved to the estimate status and signed the day it moved to
 * the signed status; an invoice carries the approved estimate's lines; a
 * payment is applied to an invoice; a budget starts from the approved total.
 * Products are generic, with no real brands.
 */

const TAX_RATE = 0.0725;

/** [name, item_type, uom, price, cost, description, active]. */
const PRODUCTS: Array<[string, "material" | "labor", string, number, number, string, boolean?]> = [
  ["Architectural Shingles", "material", "SQ", 135, 92, "Laminated asphalt shingles, limited lifetime warranty"],
  ["Synthetic Underlayment", "material", "RL", 165, 112, "Synthetic underlayment, 10 squares per roll"],
  ["Ice Barrier Membrane", "material", "RL", 118, 79, "Self-adhering membrane for valleys and eaves"],
  ["Ridge Vent", "material", "EA", 24, 14, "Shingle-over ridge vent, 4 ft section"],
  ["Drip Edge", "material", "EA", 14, 8, "Aluminum drip edge, 10 ft"],
  ["Starter Strip", "material", "BD", 56, 37, "Starter shingles, one bundle"],
  ["Hip and Ridge Cap", "material", "BD", 78, 52, "Hip and ridge cap shingles, one bundle"],
  ["Pipe Boot", "material", "EA", 36, 18, "Neoprene pipe boot with aluminum base"],
  ["Step Flashing", "material", "BX", 62, 39, "Pre-bent step flashing, box of 100"],
  ["Seamless Gutter", "material", "LF", 12, 7, "5 inch seamless aluminum gutter, installed"],
  ["Tear-Off and Disposal", "labor", "SQ", 68, 47, "Remove one layer of shingles and haul away"],
  ["Roof Installation", "labor", "SQ", 96, 71, "Install shingles, underlayment and flashing"],
  ["Leak Repair", "labor", "EA", 425, 240, "Find and repair one roof leak, materials included"],
  ["Gutter Cleaning", "labor", "EA", 185, 90, "Clean gutters and downspouts, check the roof"],
  ["Roof Inspection", "labor", "EA", 150, 60, "Full roof inspection with photos"],
  [BUSINESS_PROFILE.workOrders.laborProduct, "labor", "EA", 0, 0, "Labor paid to the installing crew"],
  ["Wood Shake Shingles", "material", "SQ", 410, 300, "Discontinued item", false],
  ["Chimney Cricket", "labor", "EA", 480, 290, "Build and flash a cricket behind the chimney"],
];

type Line = [product: string, quantity: number];

const PLAN_VISITS: Line[] = [["Gutter Cleaning", 4], ["Roof Inspection", 4]];

/** The estimate lines of each job story that got an estimate. */
const ESTIMATE_LINES: Record<string, Line[]> = {
  "hartley-birch": [["Tear-Off and Disposal", 60], ["Architectural Shingles", 30], ["Synthetic Underlayment", 3], ["Ice Barrier Membrane", 2], ["Ridge Vent", 12], ["Drip Edge", 22], ["Starter Strip", 4], ["Hip and Ridge Cap", 4], ["Roof Installation", 30]],
  "hartley-linden": [["Leak Repair", 1], ["Pipe Boot", 1]],
  "webb-aspen": [["Tear-Off and Disposal", 24], ["Architectural Shingles", 24], ["Synthetic Underlayment", 3], ["Ridge Vent", 9], ["Drip Edge", 18], ["Roof Installation", 24]],
  "natarajan-hickory": [["Tear-Off and Disposal", 28], ["Architectural Shingles", 28], ["Synthetic Underlayment", 3], ["Ridge Vent", 10], ["Drip Edge", 20], ["Hip and Ridge Cap", 3], ["Roof Installation", 28]],
  "pruitt-sycamore": [["Tear-Off and Disposal", 22], ["Architectural Shingles", 22], ["Synthetic Underlayment", 3], ["Drip Edge", 16], ["Seamless Gutter", 64], ["Roof Installation", 22]],
  "ashford-chestnut": [["Tear-Off and Disposal", 26], ["Architectural Shingles", 26], ["Synthetic Underlayment", 3], ["Ridge Vent", 11], ["Drip Edge", 19], ["Roof Installation", 26]],
  "price-poplar": [["Tear-Off and Disposal", 32], ["Architectural Shingles", 32], ["Synthetic Underlayment", 4], ["Ice Barrier Membrane", 2], ["Ridge Vent", 12], ["Drip Edge", 24], ["Roof Installation", 32]],
  "feldman-alder": [["Tear-Off and Disposal", 27], ["Architectural Shingles", 27], ["Synthetic Underlayment", 3], ["Step Flashing", 2], ["Ridge Vent", 10], ["Drip Edge", 20], ["Roof Installation", 27]],
  "lindgren-beech": [["Tear-Off and Disposal", 35], ["Architectural Shingles", 35], ["Synthetic Underlayment", 4], ["Ice Barrier Membrane", 3], ["Ridge Vent", 13], ["Drip Edge", 26], ["Roof Installation", 35]],
  "tate-spruce": [["Tear-Off and Disposal", 21], ["Architectural Shingles", 21], ["Synthetic Underlayment", 3], ["Drip Edge", 16], ["Roof Installation", 21]],
  "ferris-orchard-212": [["Tear-Off and Disposal", 31], ["Architectural Shingles", 31], ["Synthetic Underlayment", 4], ["Ridge Vent", 12], ["Drip Edge", 23], ["Roof Installation", 31]],
  "park-mulberry": [["Tear-Off and Disposal", 30], ["Architectural Shingles", 30], ["Synthetic Underlayment", 3], ["Ridge Vent", 11], ["Drip Edge", 21], ["Hip and Ridge Cap", 3], ["Roof Installation", 30]],
  "gallagher-dogwood": [["Tear-Off and Disposal", 25], ["Architectural Shingles", 25], ["Synthetic Underlayment", 3], ["Seamless Gutter", 140], ["Roof Installation", 25]],
  "ortiz-buckeye": [["Tear-Off and Disposal", 33], ["Architectural Shingles", 33], ["Synthetic Underlayment", 4], ["Ice Barrier Membrane", 2], ["Ridge Vent", 13], ["Drip Edge", 25], ["Roof Installation", 33]],
  "brennan-fox-run": [["Tear-Off and Disposal", 36], ["Architectural Shingles", 36], ["Synthetic Underlayment", 4], ["Ice Barrier Membrane", 2], ["Ridge Vent", 14], ["Drip Edge", 27], ["Seamless Gutter", 160], ["Roof Installation", 36]],
  "kessler-millstone": [["Leak Repair", 1], ["Step Flashing", 1], ["Chimney Cricket", 1]],
  "albright-larkspur": [["Leak Repair", 1], ["Ice Barrier Membrane", 1]],
  "ferris-orchard-210": [["Leak Repair", 1], ["Architectural Shingles", 1], ["Step Flashing", 1]],
  "lindgren-shed": [["Leak Repair", 1], ["Synthetic Underlayment", 1], ["Pipe Boot", 2]],
  "lakeview-commerce": PLAN_VISITS,
  "vaughn-sparrow": PLAN_VISITS,
  "ferris-quarry": PLAN_VISITS,
  "ames-prairie": PLAN_VISITS,
};

/** Estimates written but never sent: [story key, day created]. */
const DRAFT_ESTIMATES: Record<string, number> = { "gallagher-dogwood": -10 };

/** Invoices: the day sent (default: the day the job moved to Invoiced) and the payments [day, amount or "rest", method, reference]. */
const INVOICES: Record<string, { day?: number; payments: Array<[number, number | "rest", number, string]> }> = {
  "hartley-linden": { payments: [[-372, "rest", 1, "Check 1042"]] },
  "feldman-alder": { payments: [[-1, 5000, 1, "Check 2210"]] },
  "lindgren-beech": { payments: [[-58, 7000, 2, "Card ending 4242"], [-45, "rest", 1, "Check 1187"]] },
  "park-mulberry": { payments: [[-14, "rest", 3, "Bank transfer 0193"]] },
  "ferris-orchard-210": { payments: [] },
  "lindgren-shed": { payments: [[-8, "rest", 2, "Card ending 4242"]] },
  "lakeview-commerce": { day: -199, payments: [[-190, "rest", 3, "Bank transfer 0117"]] },
  "vaughn-sparrow": { day: -12, payments: [] },
};

/** Jobs with a budget. */
const BUDGETS = ["hartley-birch", "price-poplar", "feldman-alder", "lindgren-beech", "park-mulberry", "brennan-fox-run"];

/** Material orders: placed the day the job moved to Materials Ordered; [story key, delivered]. */
const MATERIAL_ORDERS: Array<[string, boolean]> = [
  ["hartley-birch", false], ["price-poplar", false], ["feldman-alder", true], ["lindgren-beech", true], ["ortiz-buckeye", false], ["brennan-fox-run", true],
];

interface WorkOrderSpec { job: string; day: When; status: string; crew: string[]; kind: "install" | "service"; labor: number; created: number; note?: string }

const WORK_ORDERS: WorkOrderSpec[] = [
  { job: "price-poplar", day: { bd: 2 }, status: "Scheduled", crew: ["taylor"], kind: "install", labor: 3840, created: -5 },
  { job: "brennan-fox-run", day: { bd: 4 }, status: "Scheduled", crew: ["avery"], kind: "install", labor: 4320, created: -3 },
  { job: "albright-larkspur", day: { bd: 1 }, status: "Scheduled", crew: ["sam"], kind: "service", labor: 240, created: -1,
    note: "Replace the membrane and the shingles in the dormer valley; photos before and after." },
  { job: "feldman-alder", day: -5, status: "Completed", crew: ["taylor"], kind: "install", labor: 3240, created: -20 },
  { job: "lindgren-beech", day: -66, status: "Completed", crew: ["avery"], kind: "install", labor: 4200, created: -70 },
  { job: "ferris-orchard-210", day: -6, status: "Completed", crew: ["sam"], kind: "service", labor: 240, created: -12,
    note: "Replace the damaged shingles on the porch roof and reseal the wall flashing; photos before and after." },
  { job: "vaughn-sparrow", day: { bd: 3 }, status: "Scheduled", crew: ["sam"], kind: "service", labor: 90, created: -4 },
  { job: "lakeview-commerce", day: { bd: 8 }, status: "New", crew: ["sam"], kind: "service", labor: 90, created: -2 },
  // No crew and no sales rep: the schedule shows the job's sales rep.
  { job: "ortiz-buckeye", day: { bd: 10 }, status: "New", crew: [], kind: "install", labor: 3960, created: -2 },
];

const story = (key: string): JobStory => STORIES.find((s) => s.key === key)!;
/** The day a job entered a status, from its story; undefined when it never did. */
function enteredDay(key: string, test: (status: string) => boolean): number | undefined {
  return story(key).timeline.find(([, status]) => test(status))?.[0];
}
/** The time a job entered a status, from its story; undefined when it never did. */
function entered(context: BuildContext, key: string, test: (status: string) => boolean): number | undefined {
  const step = story(key).timeline.find(([, status]) => test(status));
  return step ? context.clock.at(step[0], step[2] ?? "09:00") : undefined;
}

export function buildProducts(context: BuildContext): Row[] {
  return PRODUCTS.map(([name, itemType, uom, price, cost, description, active = true], index) => ({
    jnid: `product-${String(index + 1).padStart(2, "0")}`,
    type: "product",
    customer: DEMO_ACCOUNT,
    name, description, item_type: itemType, is_active: active, tax_exempt: itemType === "labor",
    uoms: [{ uom, material: { cost: itemType === "material" ? cost : 0, price: itemType === "material" ? price : 0 }, labor: { cost: itemType === "labor" ? cost : 0, price: itemType === "labor" ? price : 0 } }],
    ...authored(context, "morgan", context.clock.at(-600, "08:00")),
  }));
}

function lineItems(lines: Line[]): Row[] {
  return lines.map(([name, quantity]) => {
    const product = PRODUCTS.find(([productName]) => productName === name)!;
    const [, itemType, uom, price, cost, description] = product;
    return { name, description, item_type: itemType, uom, quantity, price, cost, amount: round2(quantity * price) };
  });
}

function totals(items: Row[]) {
  const subtotal = sum(items.map((item) => item.amount as number));
  const tax = round2(sum(items.filter((item) => item.item_type === "material").map((item) => item.amount as number)) * TAX_RATE);
  const cost = sum(items.map((item) => round2((item.quantity as number) * (item.cost as number))));
  return { subtotal, tax, total: round2(subtotal + tax), cost, margin: round2(subtotal - cost) };
}

const isSigned = (status: string) => status === BUSINESS_PROFILE.reports.signedStatus;
const isLost = (status: string) => BUSINESS_PROFILE.statusCategories.lostPrefixes.some((prefix) => status.startsWith(prefix));

export interface FinanceRecords {
  estimates: Row[];
  invoices: Row[];
  payments: Row[];
  budgets: Row[];
  materialorders: Row[];
  workorders: Row[];
  /** Invoice Sent activities. */
  invoiceEvents: Row[];
}

export function buildFinance(context: BuildContext): FinanceRecords {
  const out: FinanceRecords = { estimates: [], invoices: [], payments: [], budgets: [], materialorders: [], workorders: [], invoiceEvents: [] };
  const approved = new Map<string, Row>();
  let estimateNumber = 1001;

  // Estimates, in job order.
  for (const s of STORIES) {
    const lines = ESTIMATE_LINES[s.key];
    if (!lines) continue;
    const job = jobOf(context, s.key);
    const draftDay = DRAFT_ESTIMATES[s.key];
    const insurance = s.workflow === "Insurance";
    const signed = entered(context, s.key, isSigned);
    // Insurance scopes go out with the claim; a service plan starts signed, its estimate sent and signed the same day.
    const sent = draftDay !== undefined ? undefined
      : entered(context, s.key, (status) => status === (insurance ? "Claim Filed" : BUSINESS_PROFILE.reports.estimateStatus))
        ?? signed;
    const lost = entered(context, s.key, isLost);
    const status = draftDay !== undefined ? "Draft" : signed !== undefined ? "Approved" : lost !== undefined ? "Declined" : "Sent";
    const created = draftDay !== undefined ? context.clock.at(draftDay, "15:00") : Math.max(sent! - 3600, Number(job.date_created));
    const items = lineItems(lines);
    const estimate: Row = {
      jnid: `estimate-${s.key}`,
      number: String(estimateNumber++),
      type: "estimate",
      customer: DEMO_ACCOUNT,
      status_name: status,
      is_active: true,
      related: jobAndContact(context, s.key),
      ...salesRep(context, s.rep),
      date_estimate: created,
      date_status_change: status === "Approved" ? signed! : status === "Declined" ? lost! : status === "Sent" ? sent! : created,
      ...(sent !== undefined ? { date_sign_requested: sent } : {}),
      ...(status === "Approved" ? { date_signed: signed!, esigned: true, signature_status: "Fully Signed" } : { esigned: false }),
      ...totals(items),
      items,
      ...authored(context, s.rep, created),
      date_updated: status === "Draft" ? created : status === "Approved" ? signed! : status === "Declined" ? lost! : sent!,
    };
    out.estimates.push(estimate);
    if (status === "Approved") approved.set(s.key, estimate);
    job.approved_estimate_total = sum([...(status === "Approved" ? [estimate.total as number] : []), job.approved_estimate_total as number]);
    job.last_estimate = estimate.total;
  }

  // Invoices and the payments applied to them.
  let paymentNumber = 1;
  for (const [key, spec] of Object.entries(INVOICES)) {
    const job = jobOf(context, key);
    const estimate = approved.get(key)!;
    const sentDay = spec.day ?? enteredDay(key, (status) => status === "Invoiced")!;
    const sentAt = spec.day !== undefined ? context.clock.at(spec.day, "10:00") : entered(context, key, (status) => status === "Invoiced")!;
    const items = structuredClone(estimate.items) as Row[];
    const money = totals(items);
    const jnid = `invoice-${key}`;
    const number = `${job.number}-1`;
    let paid = 0;
    let paidInFull: number | undefined;
    for (const [day, amount, method, reference] of spec.payments) {
      const value = amount === "rest" ? round2(money.total - paid) : amount;
      paid = round2(paid + value);
      const time = context.clock.at(day, "09:30");
      if (paid === money.total) paidInFull = time;
      out.payments.push({
        jnid: `payment-${String(paymentNumber++).padStart(2, "0")}`,
        type: "payment",
        customer: DEMO_ACCOUNT,
        total: value, credit: 0, refunded_amount: 0, method_id: method, reference,
        date_payment: time,
        invoices: [{ invoice_id: jnid, invoice_no: number, amount: value, is_active: true }],
        related: jobAndContact(context, key),
        is_active: true,
        ...authored(context, "morgan", time),
      });
    }
    const invoice: Row = {
      jnid, number, type: "invoice", customer: DEMO_ACCOUNT,
      ...(paidInFull !== undefined ? { status: 4, status_name: "Closed" } : { status: 2, status_name: "Sent" }),
      is_active: true,
      related: jobAndContact(context, key),
      ...salesRep(context, story(key).rep),
      date_invoice: sentAt - 1800,
      date_status_change: paidInFull ?? sentAt,
      date_due: context.clock.at(sentDay + 30, "00:00"),
      ...(paidInFull !== undefined ? { date_paid_in_full: paidInFull } : {}),
      esigned: false,
      ...money,
      total_paid: paid,
      due: round2(money.total - paid),
      items,
      ...authored(context, "morgan", sentAt - 1800),
      date_updated: paidInFull ?? sentAt,
    };
    out.invoices.push(invoice);
    out.invoiceEvents.push({
      jnid: `invoice-sent-${key}`,
      type: "activity",
      customer: DEMO_ACCOUNT,
      record_type_name: "Invoice Sent",
      is_status_change: false,
      is_active: true,
      is_editable: false,
      is_private: false,
      note: `Invoice ${number} sent to the customer`,
      primary: { id: jnid, type: "invoice", number },
      related: [jobRef(job)],
      ...authored(context, "morgan", sentAt),
    });
  }

  // Budgets: costs from the approved estimate, a commission for the sales rep.
  for (const key of BUDGETS) {
    const estimate = approved.get(key)!;
    const rep = userOf(context, story(key).rep);
    const items = estimate.items as Row[];
    const costOf = (type: string) => sum(items.filter((item) => item.item_type === type).map((item) => round2((item.quantity as number) * (item.cost as number))));
    const costs = [
      { description: "Materials", amount: costOf("material"), quantity: 1, is_percentage: false },
      { description: "Labor", amount: costOf("labor"), quantity: 1, is_percentage: false },
      { description: "Dumpster and permit", amount: 650, quantity: 1, is_percentage: false },
    ];
    const revenue = estimate.total as number;
    const totalCost = sum(costs.map((cost) => cost.amount));
    const grossProfit = round2(revenue - totalCost);
    const paidOut = story(key).timeline.some(([, status]) => BUSINESS_PROFILE.statusCategories.closedWon.includes(status as never));
    const commission = round2(grossProfit * 0.1);
    const netProfit = round2(grossProfit - commission);
    const time = context.clock.at(enteredDay(key, isSigned)! + 1, "09:00");
    out.budgets.push({
      jnid: `budget-${key}`,
      number: String(out.budgets.length + 1),
      type: "budget",
      customer: DEMO_ACCOUNT,
      status_name: "Active",
      is_active: true,
      related: jobAndContact(context, key),
      ...salesRep(context, story(key).rep),
      date_budget: time,
      revenue, total_cost: totalCost, gross_profit: grossProfit, gross_margin: round2((grossProfit / revenue) * 100),
      total_commissions: commission, net_profit: netProfit, net_margin: round2((netProfit / revenue) * 100),
      costs,
      commissions: [{ to: rep.id, to_name: fullName(rep), description: "Sales commission", amount: commission, percentage: 10, of: "gross_profit", is_amount: false, is_paid: paidOut,
        ...(paidOut ? { date_paid: entered(context, key, (status) => status === "Paid in Full")! } : {}) }],
      ...authored(context, "alex", time),
    });
  }

  // Material orders: the material lines of the approved estimate, from the supplier.
  MATERIAL_ORDERS.forEach(([key, delivered], index) => {
    const job = jobOf(context, key);
    const estimate = approved.get(key)!;
    const time = entered(context, key, (status) => status === "Materials Ordered")!;
    const items: Row[] = (estimate.items as Row[]).filter((item) => item.item_type === "material").map((item) => ({ ...item, amount: round2((item.quantity as number) * (item.cost as number)) }));
    out.materialorders.push({
      jnid: `materialorder-${key}`,
      number: String(601 + index),
      type: "materialorder",
      customer: DEMO_ACCOUNT,
      status_name: delivered ? "Delivered" : "Ordered",
      is_active: true,
      related: jobAndContact(context, key),
      ...salesRep(context, story(key).rep),
      date_materialorder: time,
      supplier: { type: "Example Supply Co.", branch: "Maple Hollow", status: delivered ? "Delivered" : "Ordered", po: `PO-${job.number}`, delivery_time: "Morning" },
      total_line_item_cost: sum(items.map((item) => round2((item.quantity as number) * (item.cost as number)))),
      total_line_item_price: sum(items.map((item) => round2((item.quantity as number) * (item.price as number)))),
      items,
      ...authored(context, "taylor", time),
    });
  });

  // Work orders: crew installs and service visits, all-day, on the account's PDF template.
  WORK_ORDERS.forEach((spec, index) => {
    const day = dayOf(context, spec.day);
    const start = context.clock.at(day, "00:00");
    const contact = jobAndContact(context, spec.job)[1]!;
    const note = spec.kind === "service"
      ? serviceTechnicianNote(context.clock.usDate(day), spec.note ?? "Check the gutters and the flashing; photos before and after.")
      : `Install per the signed estimate. Call ${contact.name} the evening before. Dumpster goes on the driveway.`;
    const labor = { cost: spec.labor, price: spec.labor };
    const items = [{ name: BUSINESS_PROFILE.workOrders.laborProduct, description: spec.kind === "service" ? "Service visit" : "Crew labor for the install",
      item_type: "labor", uom: "EA", quantity: 1, price: spec.labor, cost: spec.labor, amount: spec.labor, labor }];
    const jnid = `workorder-${spec.job}`;
    const time = context.clock.at(spec.created, "16:00");
    out.workorders.push({
      jnid,
      number: String(301 + index),
      type: "workorder",
      customer: DEMO_ACCOUNT,
      related: jobAndContact(context, spec.job),
      location: { id: 1 },
      ...statusOf(context, "workorder", BUSINESS_PROFILE.workOrders.type, spec.status),
      is_active: true,
      all_day: true,
      all_day_start_date: context.clock.usDate(day),
      all_day_end_date: context.clock.usDate(day),
      date_start: start,
      date_end: start,
      owners: owners(context, spec.crew),
      customer_note: note,
      internal_note: note,
      sections: [],
      items,
      total_line_item_cost: spec.labor,
      total_line_item_price: spec.labor,
      subcontractors: [],
      template_id: DEMO_TEMPLATE_ID,
      attachment_id: `${jnid}-pdf`,
      ...authored(context, spec.crew.includes("sam") ? "morgan" : "taylor", time),
    });
  });

  return out;
}
