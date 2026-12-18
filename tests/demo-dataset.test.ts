import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_PROFILE } from "../src/business/profile.js";
import { loadConfig } from "../src/config.js";
import { createDemoClock } from "../src/demo/clock.js";
import { buildDemoDataset, DEMO_ACCOUNT } from "../src/demo/dataset/index.js";
import { buildPodiumDataset } from "../src/demo/dataset/podium.js";
import { createDemoFetch } from "../src/demo/fetch.js";
import { DEMO_API_KEY, jobNimbusHandlers } from "../src/demo/jobnimbus-api.js";
import { createDemoState, type DemoState, type Row } from "../src/demo/state.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { officeDateTime } from "../src/jobnimbus/office-time.js";
import { cutoffToUnix } from "../src/jobnimbus/operational-reads.js";
import { taskTypesOf, workflowsOf } from "../src/jobnimbus/settings.js";
import { hasSpanish } from "./support/english.js";
import { SETTINGS } from "./support/settings-fixture.js";

// Wednesday 2026-12-16, 10:30 in the office (America/New_York, EST).
const WEDNESDAY = Date.UTC(2026, 11, 16, 15, 30);

describe("demo clock", () => {
  it("anchors today to the office day of the start, not the UTC day", () => {
    // 22:00 on Tuesday in the office is already Wednesday in UTC.
    const clock = createDemoClock(Date.UTC(2026, 11, 16, 3, 0));
    expect(clock.today).toBe("2026-12-15");
    expect(clock.iso(0)).toBe("2026-12-15");
  });

  it("gives office dates and times relative to today", () => {
    const clock = createDemoClock(WEDNESDAY);
    expect(clock.iso(0)).toBe("2026-12-16");
    expect(clock.iso(-16)).toBe("2026-11-30");
    expect(clock.iso(16)).toBe("2027-01-01");
    expect(clock.usDate(2)).toBe("12/18/2026");
    expect(clock.at(0, "08:00")).toBe(cutoffToUnix("2026-12-16T08:00"));
    expect(clock.at(0, "08:00")).toBe(Date.UTC(2026, 11, 16, 13, 0) / 1000);
    expect(clock.at(1)).toBe(cutoffToUnix("2026-12-17"));
  });

  it("follows daylight saving time in the office zone", () => {
    // Friday 2027-03-12; clocks move forward on Sunday 2027-03-14.
    const clock = createDemoClock(Date.UTC(2027, 2, 12, 15, 0));
    expect(clock.at(0, "09:00")).toBe(Date.UTC(2027, 2, 12, 14, 0) / 1000);
    expect(clock.at(3, "09:00")).toBe(Date.UTC(2027, 2, 15, 13, 0) / 1000);
  });

  it("counts business days from today, skipping weekends", () => {
    const wednesday = createDemoClock(WEDNESDAY);
    expect([0, 1, 2, 3, 4, 5].map((n) => wednesday.businessDay(n))).toEqual([0, 1, 2, 5, 6, 7]);
    expect([-1, -2, -3].map((n) => wednesday.businessDay(n))).toEqual([-1, -2, -5]);
    // On a Saturday, business day 0 is the next Monday; -1 is the Friday before.
    const saturday = createDemoClock(Date.UTC(2026, 11, 19, 15, 0));
    expect(saturday.businessDay(0)).toBe(2);
    expect(saturday.businessDay(1)).toBe(3);
    expect(saturday.businessDay(-1)).toBe(-1);
  });

  it("rejects a time that is not HH:mm", () => {
    const clock = createDemoClock(WEDNESDAY);
    expect(() => clock.at(0, "8am")).toThrow(/HH:mm/);
  });
});

// ---- The JobNimbus dataset ----

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const DAY_S = 86_400;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Uint8Array);
const round2 = (value: number) => Math.round(value * 100) / 100;
const sum = (values: number[]) => round2(values.reduce((total, value) => total + value, 0));

/** Every string in a value, with the path it was found at. */
function strings(value: unknown, path = "$"): Array<[string, string]> {
  if (typeof value === "string") return [[path, value]];
  if (Array.isArray(value)) return value.flatMap((item, index) => strings(item, `${path}[${index}]`));
  if (isRow(value)) return Object.entries(value).flatMap(([key, item]) => strings(item, `${path}.${key}`));
  return [];
}

const dataset = buildDemoDataset(WEDNESDAY);
const { tables } = dataset;
const byId = (rows: Row[]) => new Map(rows.map((row) => [row.jnid as string, row]));
const jobs = byId(tables.jobs);
const contacts = byId(tables.contacts);
const users = new Map(dataset.users.map((user) => [user.id as string, user]));
const userName = (user: Row) => `${user.first_name} ${user.last_name}`;
const activities = (type: string) => tables.activities.filter((row) => row.record_type_name === type);

describe("demo dataset: determinism", () => {
  it("is the same for the same start", () => {
    expect(buildDemoDataset(WEDNESDAY)).toEqual(dataset);
  }, 30_000);

  it("keeps every id and moves every date by the same number of office days for another start", () => {
    const week = 7;
    const later = buildDemoDataset(WEDNESDAY + week * DAY_S * 1000);
    const shiftDay = (iso: string) => {
      const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
      return new Date(Date.UTC(year, month - 1, day + week)).toISOString().slice(0, 10);
    };
    const shiftText = (text: string) => text
      .replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (_m, y, m, d) => shiftDay(`${y}-${m}-${d}`))
      .replace(/\b(\d{2})\/(\d{2})\/(\d{4})\b/g, (_m, m, d, y) => { const [yy, mm, dd] = shiftDay(`${y}-${m}-${d}`).split("-"); return `${mm}/${dd}/${yy}`; });
    let dates = 0;
    const compare = (a: unknown, b: unknown, path: string): void => {
      if (typeof a === "number" && (/\.(date_[a-z_]+|cf_date_\d+)$/.test(path) || path === "$.usersUpdated")) {
        dates += 1;
        const [dayA, timeA] = officeDateTime(a)!.split(" ");
        const [dayB, timeB] = officeDateTime(b)!.split(" ");
        expect(`${shiftDay(dayA!)} ${timeA}`, path).toBe(`${dayB} ${timeB}`);
      } else if (typeof a === "string") {
        expect(b, path).toBe(shiftText(a));
      } else if (Array.isArray(a) || isRow(a)) {
        expect(Object.keys(b as object), path).toEqual(Object.keys(a));
        for (const [key, item] of Object.entries(a)) compare(item, (b as Record<string, unknown>)[key], `${path}.${key}`);
      } else {
        expect(b, path).toEqual(a);
      }
    };
    compare({ ...dataset, files: undefined }, { ...later, files: undefined }, "$");
    expect(dates).toBeGreaterThan(500);
    expect(Object.keys(later.files)).toEqual(Object.keys(dataset.files));
  });
});

describe("demo dataset: size and variety", () => {
  it("has the account's people and records in about the expected numbers", () => {
    expect(dataset.account).toBe(DEMO_ACCOUNT);
    expect(dataset.users).toHaveLength(11);
    expect(dataset.users.filter((user) => user.is_active === false)).toHaveLength(1);
    expect(tables.contacts.length).toBeGreaterThanOrEqual(22);
    expect(tables.contacts.filter((row) => row.is_active === false).length).toBeGreaterThanOrEqual(1);
    expect(tables.jobs.filter((row) => row.is_active !== false).length).toBeGreaterThanOrEqual(28);
    expect(tables.jobs.filter((row) => row.is_active === false)).toHaveLength(2);
    expect(tables.tasks.length).toBeGreaterThanOrEqual(32);
    expect(activities("Note").length).toBeGreaterThanOrEqual(45);
    expect(activities("Email").length).toBeGreaterThanOrEqual(6);
    expect(activities("Status Changed").length).toBeGreaterThanOrEqual(70);
    expect(tables.files.length).toBeGreaterThanOrEqual(20);
    expect(tables.products.length).toBeGreaterThanOrEqual(12);
    expect(tables.estimates.length).toBeGreaterThanOrEqual(18);
    expect(tables.invoices.length).toBeGreaterThanOrEqual(6);
    expect(tables.payments.length).toBeGreaterThanOrEqual(5);
    expect(tables.budgets.length).toBeGreaterThanOrEqual(5);
    expect(tables.materialorders.length).toBeGreaterThanOrEqual(5);
    expect(tables.workorders.length).toBeGreaterThanOrEqual(7);
  });

  it("uses every active job workflow and the statuses the reports look for", () => {
    const inUse = new Set(tables.jobs.map((job) => job.record_type_name));
    expect([...inUse].sort()).toEqual(["Insurance", "Retail", "Service", "Service Plan"]);
    const statuses = new Set(tables.jobs.map((job) => job.status_name));
    for (const status of ["Lead", "Estimate Sent", "Signed Contract", "Materials Ordered", "Job Scheduled", "Invoiced", "Paid in Full", "Lost - Price", "Lost - Not Covered"]) {
      expect(statuses, status).toContain(status);
    }
  });

  it("dates tasks around today: overdue, today, this week, next week, done and deactivated", () => {
    const clock = createDemoClock(WEDNESDAY);
    const pending = tables.tasks.filter((task) => task.is_active === true && task.is_completed === false);
    expect(pending.filter((task) => (task.date_start as number) < clock.at(0))).toHaveLength(5);
    expect(pending.filter((task) => (task.date_start as number) >= clock.at(0) && (task.date_start as number) < clock.at(1)).length).toBeGreaterThanOrEqual(5);
    expect(pending.filter((task) => (task.date_start as number) >= clock.at(1) && (task.date_start as number) < clock.at(8)).length).toBeGreaterThanOrEqual(8);
    expect(tables.tasks.filter((task) => task.is_completed === true).length).toBeGreaterThanOrEqual(6);
    expect(tables.tasks.filter((task) => task.is_active === false)).toHaveLength(1);
  });

  it("has files of every open type, one private, one document that is not a PDF and one over 2 MB", () => {
    const types = new Set(tables.files.map((file) => file.record_type_name));
    for (const type of BUSINESS_PROFILE.files.openTypes) expect(types, type).toContain(type);
    expect(types).toContain("Photo");
    expect(tables.files.filter((file) => file.is_private === true)).toHaveLength(1);
    expect(tables.files.filter((file) => file.record_type_name !== "Photo" && file.content_type !== "application/pdf")).toHaveLength(1);
    expect(tables.files.filter((file) => file.record_type_name !== "Photo" && (file.size as number) > 2 * 1024 * 1024)).toHaveLength(1);
  });
});

describe("demo dataset: referential integrity", () => {
  const allRows = Object.values(tables).flat();

  it("gives every record a unique, valid id and the account as customer", () => {
    const ids = allRows.map((row) => row.jnid as string);
    expect(ids.every((id) => ID.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    for (const row of allRows) if (row.customer !== undefined) expect(row.customer, row.jnid as string).toBe(DEMO_ACCOUNT);
  });

  it("links every job to its contact and every reference to a record that exists", () => {
    for (const job of tables.jobs) {
      const contact = contacts.get((job.primary as Row).id as string);
      expect(contact, job.jnid as string).toBeDefined();
      expect((job.primary as Row).name).toBe(contact!.display_name);
    }
    for (const row of allRows) {
      for (const ref of [...(Array.isArray(row.related) ? row.related : []), ...(isRow(row.primary) ? [row.primary] : [])] as Row[]) {
        const tableOf: Record<string, Map<string, Row>> = { job: jobs, contact: contacts, task: byId(tables.tasks), invoice: byId(tables.invoices) };
        const target = tableOf[ref.type as string];
        expect(target, `${row.jnid} -> ${ref.type}`).toBeDefined();
        expect(target!.has(ref.id as string), `${row.jnid} -> ${ref.id}`).toBe(true);
        if (ref.type === "job" && ref.number !== undefined) expect(ref.number).toBe(jobs.get(ref.id as string)!.number);
      }
    }
  });

  it("assigns owners, sales reps and authors that are users of the account", () => {
    for (const row of allRows) {
      for (const owner of (Array.isArray(row.owners) ? row.owners : []) as Row[]) expect(users.has(owner.id as string), `${row.jnid} owner`).toBe(true);
      if (row.sales_rep !== undefined) {
        const rep = users.get(row.sales_rep as string);
        expect(rep, `${row.jnid} rep`).toBeDefined();
        expect(row.sales_rep_name).toBe(userName(rep!));
      }
      if (row.created_by !== undefined) {
        const author = users.get(row.created_by as string);
        expect(author, `${row.jnid} author`).toBeDefined();
        expect(row.created_by_name).toBe(userName(author!));
      }
    }
  });

  it("gives jobs, contacts and tasks workflow, status and type ids that match the settings", () => {
    const check = (row: Row, kind: "job" | "contact") => {
      const workflow = workflowsOf(dataset.settings, kind).find((w) => w.id === row.record_type);
      expect(workflow?.name, row.jnid as string).toBe(row.record_type_name);
      const status = workflow!.statuses.find((s) => s.id === row.status);
      expect(status?.name, row.jnid as string).toBe(row.status_name);
    };
    tables.jobs.forEach((job) => check(job, "job"));
    tables.contacts.forEach((contact) => check(contact, "contact"));
    const types = taskTypesOf(dataset.settings);
    for (const task of tables.tasks) {
      const type = types.find((t) => t.id === task.record_type);
      expect(type?.name, task.jnid as string).toBe(task.record_type_name);
      expect(type?.is_active, task.jnid as string).toBe(true);
    }
  });

  it("records each job's status history as Status Changed activities ending in its current status", () => {
    const changes = activities("Status Changed");
    for (const job of tables.jobs) {
      const own = changes.filter((a) => (a.primary as Row).id === job.jnid).sort((a, b) => (a.date_created as number) - (b.date_created as number));
      if (own.length === 0) {
        // A job still in the status it was created in has no history yet.
        expect(job.date_status_change, job.jnid as string).toBe(job.date_created);
        continue;
      }
      own.forEach((change, index) => {
        if (index > 0) expect((change.primary as Row).old_status).toBe((own[index - 1]!.primary as Row).new_status);
        expect(change.date_created as number).toBeGreaterThanOrEqual(job.date_created as number);
      });
      const last = own.at(-1)!;
      expect((last.primary as Row).new_status, job.jnid as string).toBe(job.status);
      expect(last.date_created, job.jnid as string).toBe(job.date_status_change);
    }
    expect(tables.jobs.filter((job) => changes.some((a) => (a.primary as Row).id === job.jnid)).length).toBeGreaterThanOrEqual(26);
  });

  it("links finance records, work orders, files, notes and tasks to jobs", () => {
    for (const table of ["estimates", "invoices", "budgets", "materialorders", "workorders", "files", "tasks"] as const) {
      for (const row of tables[table]) {
        expect((row.related as Row[]).some((ref) => ref.type === "job"), `${table} ${row.jnid}`).toBe(true);
      }
    }
    for (const note of activities("Note")) expect(["job", "contact"]).toContain((note.primary as Row).type);
  });
});

describe("demo dataset: finance arithmetic", () => {
  const lines = (row: Row) => (row.items as Row[]);

  it("adds up estimate and invoice lines, tax and totals", () => {
    for (const row of [...tables.estimates, ...tables.invoices]) {
      for (const item of lines(row)) expect(item.amount, row.jnid as string).toBe(round2((item.quantity as number) * (item.price as number)));
      expect(row.subtotal, row.jnid as string).toBe(sum(lines(row).map((item) => item.amount as number)));
      expect(row.total, row.jnid as string).toBe(round2((row.subtotal as number) + (row.tax as number)));
      expect(row.margin, row.jnid as string).toBe(round2((row.subtotal as number) - (row.cost as number)));
    }
  });

  it("applies payments to invoices so that what is paid and due add up", () => {
    for (const payment of tables.payments) {
      expect(payment.total).toBe(sum((payment.invoices as Row[]).map((applied) => applied.amount as number)));
    }
    for (const invoice of tables.invoices) {
      const paid = tables.payments.flatMap((payment) => (payment.invoices as Row[]).filter((applied) => applied.invoice_id === invoice.jnid));
      expect(invoice.total_paid, invoice.jnid as string).toBe(sum(paid.map((applied) => applied.amount as number)));
      expect(invoice.due, invoice.jnid as string).toBe(round2((invoice.total as number) - (invoice.total_paid as number)));
      expect(invoice.due as number).toBeGreaterThanOrEqual(0);
      expect(invoice.status_name, invoice.jnid as string).toBe(invoice.due === 0 ? "Closed" : "Sent");
      expect(invoice.date_paid_in_full === undefined, invoice.jnid as string).toBe(invoice.due !== 0);
    }
  });

  it("keeps budgets, material orders and work orders consistent", () => {
    for (const budget of tables.budgets) {
      expect(budget.total_cost).toBe(sum((budget.costs as Row[]).map((cost) => cost.amount as number)));
      expect(budget.total_commissions).toBe(sum((budget.commissions as Row[]).map((c) => c.amount as number)));
      expect(budget.gross_profit).toBe(round2((budget.revenue as number) - (budget.total_cost as number)));
      expect(budget.net_profit).toBe(round2((budget.gross_profit as number) - (budget.total_commissions as number)));
      expect(budget.gross_margin).toBe(round2(((budget.gross_profit as number) / (budget.revenue as number)) * 100));
      expect(budget.net_margin).toBe(round2(((budget.net_profit as number) / (budget.revenue as number)) * 100));
    }
    for (const order of [...tables.materialorders, ...tables.workorders]) {
      expect(order.total_line_item_cost, order.jnid as string).toBe(sum(lines(order).map((item) => round2((item.quantity as number) * (item.cost as number)))));
      expect(order.total_line_item_price, order.jnid as string).toBe(sum(lines(order).map((item) => round2((item.quantity as number) * (item.price as number)))));
    }
  });

  it("matches each job's estimate totals with its estimates", () => {
    for (const job of tables.jobs) {
      const own = tables.estimates.filter((e) => (e.related as Row[]).some((ref) => ref.id === job.jnid))
        .sort((a, b) => (a.date_created as number) - (b.date_created as number));
      const approved = own.filter((e) => e.status_name === "Approved");
      expect(job.approved_estimate_total, job.jnid as string).toBe(sum(approved.map((e) => e.total as number)));
      expect(job.last_estimate, job.jnid as string).toBe(own.length ? own.at(-1)!.total : 0);
    }
  });
});

describe("demo dataset: fiction rules", () => {
  const all = strings({ ...dataset, files: undefined });

  it("uses only 555-0100 to 555-0199 phone numbers", () => {
    const phones = all.flatMap(([path, text]) => [...text.matchAll(/\+?1?[ (.-]*\d{3}[ ).-]*\d{3}[ .-]*\d{4}\b/g)].map((m) => [path, m[0]] as const));
    expect(phones.length).toBeGreaterThan(20);
    for (const [path, phone] of phones) expect(phone.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, ""), path).toMatch(/^55555501\d\d$/);
  });

  it("uses only the staff domain and example customer domains in email addresses", () => {
    const emails = all.flatMap(([path, text]) => [...text.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)].map((m) => [path, m[1]!] as const));
    expect(emails.length).toBeGreaterThan(20);
    for (const [path, domain] of emails) expect(["summit-roofing.example", "example.com", "example.net", "example.org"], path).toContain(domain.toLowerCase());
  });

  it("writes every text in English and printable ASCII", () => {
    for (const [path, text] of all) {
      expect(/^[\x20-\x7e\n]*$/.test(text), path).toBe(true);
      expect(hasSpanish(text), `${path}: ${text}`).toBe(false);
    }
    for (const [id, bytes] of Object.entries(dataset.files)) {
      expect(new TextDecoder().decode(bytes.subarray(0, 5)), id).toBe("%PDF-");
      expect(bytes.every((byte) => byte === 0x0a || (byte >= 0x20 && byte <= 0x7e)), id).toBe(true);
    }
  });

  it("puts customers only in the two invented towns, on streets that share no word with them", () => {
    const towns = new Map([["Maple Hollow", "00110"], ["Cedar Ridge", "00128"]]);
    const townWords = /\b(maple|hollow|cedar|ridge|summit)\b/i;
    for (const row of [...tables.contacts, ...tables.jobs]) {
      expect(towns.get(row.city as string), `${row.jnid} ${row.city}`).toBe(row.zip);
      expect(row.state_text).toBe("OH");
      expect(townWords.test(row.address_line1 as string), `${row.jnid} ${row.address_line1}`).toBe(false);
    }
  });
});

describe("demo dataset: matches the business profile", () => {
  const jobWorkflows = workflowsOf(dataset.settings, "job");
  const jobStatusNames = new Set(jobWorkflows.flatMap((w) => w.statuses.map((s) => s.name)));

  it("uses the Summit settings of the test fixture, plus work order workflows", () => {
    const { workflows, ...rest } = dataset.settings as typeof SETTINGS;
    const { workflows: fixtureWorkflows, ...fixtureRest } = SETTINGS;
    expect(rest).toEqual(fixtureRest);
    expect(workflows.filter((w) => w.object_type !== "workorder")).toEqual(fixtureWorkflows);
  });

  it("has the statuses the profile and the reports name", () => {
    const { closedWon, closed, lost, lostPrefixes } = BUSINESS_PROFILE.statusCategories;
    for (const name of [...closedWon, ...closed, ...lost]) expect(jobStatusNames, name).toContain(name);
    for (const prefix of lostPrefixes) expect([...jobStatusNames].some((name) => name.startsWith(prefix)), prefix).toBe(true);
    expect(jobStatusNames).toContain(BUSINESS_PROFILE.reports.signedStatus);
    expect(jobStatusNames).toContain(BUSINESS_PROFILE.reports.estimateStatus);
    const contactWorkflow = workflowsOf(dataset.settings, "contact").find((w) => w.name === BUSINESS_PROFILE.contacts.defaultWorkflow);
    expect(contactWorkflow?.statuses.map((s) => s.name)).toContain(BUSINESS_PROFILE.contacts.defaultStatus);
  });

  it("defines the writable custom fields, with values on jobs, and the read-only ones", () => {
    const fields = (dataset.settings as typeof SETTINGS).custom_fields_job;
    for (const writable of BUSINESS_PROFILE.customFields.writableJob) {
      const field = fields.find((f) => f.title.trim() === writable.label);
      expect(field?.type, writable.label).toBe(writable.type);
      expect(tables.jobs.some((job) => job[field!.field] !== undefined), writable.label).toBe(true);
    }
    for (const label of ["Insurance Carrier", "Squares", "Claim Amount"]) expect(fields.map((f) => f.title)).toContain(label);
    const keys = new Set(fields.map((f) => f.field));
    for (const job of tables.jobs) for (const name of Object.keys(job).filter((k) => k.startsWith("cf_"))) expect(keys, `${job.jnid} ${name}`).toContain(name);
  });

  it("has the work order type and status, the labor product and files of known types", () => {
    const roofing = workflowsOf(dataset.settings, "workorder").find((w) => w.name === BUSINESS_PROFILE.workOrders.type);
    expect(roofing?.statuses.map((s) => s.name)).toContain(BUSINESS_PROFILE.workOrders.status);
    for (const order of tables.workorders) {
      const workflow = workflowsOf(dataset.settings, "workorder").find((w) => w.id === order.record_type);
      expect(workflow?.statuses.find((s) => s.id === order.status)?.name, order.jnid as string).toBe(order.status_name);
      expect(order.template_id).toBe("tpl-summit-wo");
    }
    expect(tables.products.find((p) => p.name === BUSINESS_PROFILE.workOrders.laborProduct)?.is_active).toBe(true);
    expect(tables.products.filter((p) => p.is_active === false)).toHaveLength(1);
    const known = new Set([...BUSINESS_PROFILE.files.openTypes, "Photo", "Estimate", "Invoice", "Work Order", "Material Order", "Credit Memo", "Claim Paperwork", "Financing Paperwork"]);
    for (const file of tables.files) expect(known, file.jnid as string).toContain(file.record_type_name);
  });

  it("keeps the bytes of every PDF, with the declared size; photos and other files are never downloaded", () => {
    const pdfs = tables.files.filter((f) => f.content_type === "application/pdf");
    expect(Object.keys(dataset.files).sort()).toEqual(pdfs.map((f) => f.jnid as string).sort());
    for (const file of pdfs) expect(dataset.files[file.jnid as string]!.length, file.jnid as string).toBe(file.size);
  });
});


describe("demo dataset: the tour of docs/DEMO.md through the real client (scenes 1 and 4 to 8)", () => {
  const config = loadConfig({ JOBNIMBUS_API_KEY: DEMO_API_KEY, OPS_MCP_PROFILE: "ops" });
  let state: DemoState;
  let client: JobNimbusClient;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(WEDNESDAY);
    state = createDemoState(buildDemoDataset(WEDNESDAY), () => Date.now());
    client = new JobNimbusClient(config, createDemoFetch(jobNimbusHandlers(state)));
  });
  afterEach(() => vi.useRealTimers());

  it("1. shows the service tech's work orders and tasks on this week's crew schedule", async () => {
    const result = await client.schedule({ crew: "Sam" });
    expect(result.complete).toBe(true);
    expect(result.crew_matched).toEqual([{ id: "user-sam", name: "Sam Okafor", is_active: true }]);
    expect(result.sections.work_orders.total).toBeGreaterThanOrEqual(2);
    expect(result.sections.tasks.total).toBeGreaterThanOrEqual(2);
    const crews = await client.schedule({});
    expect(crews.by_crew.length).toBeGreaterThanOrEqual(4);
    expect(crews.warnings).toEqual([]);
  });

  it("4. finds the Hartley job on Birch from partial words, and reads its whole context", async () => {
    const partial = await client.searchJobs({ query: "Hartley Birch" });
    expect(partial.match_mode).toBe("partial_words");
    expect(partial.results.map((job) => job.jnid)).toEqual(["job-hartley-birch"]);
    const byClient = await client.searchJobs({ query: "Hartley" });
    expect(byClient.results.map((job) => job.jnid).sort()).toEqual(["job-hartley-birch", "job-hartley-linden"]);
    const context = await client.getJobContext({ jnid: "job-hartley-birch", include: ["financials", "files", "custom_fields"] }) as unknown as Record<string, Row>;
    expect(context.partial).toBe(false);
    expect((context.notes as Row).total).toBeGreaterThanOrEqual(5);
    expect((context.pending_tasks as Row).total).toBeGreaterThanOrEqual(1);
    expect(((context.files as Row).data as Row).documents_total).toBeGreaterThanOrEqual(5);
    expect(((context.files as Row).data as Row).photos_count).toBe(2);
    expect(((context.custom_fields as Row).data as Row).job).toEqual(expect.arrayContaining([{ label: "Subdivision", type: "string", value: "Stonegate" }]));
    expect((((context.financials as Row).data as Row).summary as Row).estimated_total).toBeGreaterThan(10_000);
  });

  it("5. returns the permit PDF of that job", async () => {
    const result = await client.getJobFile({ job_jnid: "job-hartley-birch", file_jnid: "file-hartley-permit" });
    expect(result.info.file).toMatchObject({ record_type_name: "Permit", content_type: "application/pdf" });
    const text = Buffer.from(result.resource.blob, "base64").toString("latin1");
    expect(text.startsWith("%PDF-")).toBe(true);
    expect(text).toContain("418 Birch Ln, Maple Hollow, OH 00110");
  });

  it("6. lists the estimates that need a follow-up, and sales by rep this month", async () => {
    const followups = await client.estimateFollowups({ min_days_waiting: 7 });
    expect(followups.results.map((job) => job.jnid).sort()).toEqual(["job-kessler-millstone", "job-natarajan-hickory", "job-webb-aspen"]);
    const sales = await client.salesReport({ month: createDemoClock(WEDNESDAY).today.slice(0, 7) });
    expect(sales.complete).toBe(true);
    expect(sales.by_sales_rep.length).toBeGreaterThanOrEqual(3);
    expect(sales.by_sales_rep.reduce((total, rep) => total + (rep.signed ?? 0), 0)).toBeGreaterThanOrEqual(3);
  });

  it("7. moves the job to Job Scheduled and adds the install task for tomorrow at 8; the change shows as recent activity", async () => {
    const moved = await client.updateJobStatus({ jnid: "job-hartley-birch", statusName: "Job Scheduled" });
    expect(moved).toMatchObject({ status: "updated", previous_status: "Materials Ordered", new_status: "Job Scheduled", warnings: [] });
    const tomorrow = createDemoClock(WEDNESDAY).iso(1);
    const task = await client.createTask({ title: "Install", dateStart: [tomorrow, "08:00"].join("T"), recordTypeName: "Task", relatedId: "job-hartley-birch", ownerIds: ["user-sam"] });
    expect(task.warnings).toEqual([]);
    vi.setSystemTime(WEDNESDAY + 60_000);
    const recent = await client.recentActivity({ hours_back: 1 });
    expect(recent.summary.status_changes).toBe(1);
    const schedule = await client.schedule({ from_date: tomorrow, to_date: tomorrow, crew: "Sam", include: ["tasks"] });
    expect(schedule.total_items).toBe(1);
  });

  it("8. drafts a work order for the service tech, then creates it and reads it back", async () => {
    const input = { job_id: "job-hartley-birch", kind: "service_technician" as const, items: [{ name: "Leak Repair", description: "Reseal the chimney flashing before the install.", quantity: 1 }] };
    const draft = await client.createWorkOrder(input) as Row;
    expect(draft).toMatchObject({ status: "draft_not_sent", warnings: [] });
    expect(state.tables.workorders.size).toBe(buildDemoDataset(WEDNESDAY).tables.workorders.length);
    const created = await client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id as string });
    expect(created).toMatchObject({ status: "created", verified: true, warnings: [] });
  });
});

// ---- The Podium dataset ----

const podium = buildPodiumDataset(WEDNESDAY, dataset);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const podiumMessages = Object.values(podium.messages).flat();
const jnidOf = (contact: Row) => (contact.attributes as Row[]).find((row) => row.label === BUSINESS_PROFILE.podium.jobNimbusIdAttribute)?.value as string | undefined;

describe("demo dataset: Podium", () => {
  it("is the same for the same start, and the JobNimbus data does not change under it", () => {
    expect(buildPodiumDataset(WEDNESDAY, dataset)).toEqual(podium);
    expect(buildDemoDataset(WEDNESDAY)).toEqual(dataset);
  }, 30_000);

  it("has the expected locations, people, conversations and calls", () => {
    expect(podium.locations.map((row) => [row.name, row.archived])).toEqual([["Summit Roofing - Maple Hollow", false], ["Summit Roofing - Storm Line", true]]);
    expect(podium.users.filter((row) => row.isAgent === true)).toHaveLength(1);
    expect(podium.users.length).toBeGreaterThanOrEqual(6);
    expect(podium.contacts.length).toBeGreaterThanOrEqual(18);
    expect(podium.conversations.length).toBeGreaterThanOrEqual(15);
    expect(podiumMessages.length).toBeGreaterThanOrEqual(110);
    expect(Math.max(...Object.values(podium.messages).map((rows) => rows.length))).toBeGreaterThan(60);
    expect(podium.conversations.filter((row) => row.closed === true).length).toBeGreaterThanOrEqual(3);
    expect(podium.conversations.filter((row) => (row.channel as Row).type === "email")).toHaveLength(2);
    expect(podium.calls.length).toBeGreaterThanOrEqual(12);
    expect(new Set(podium.calls.map((row) => row.status))).toEqual(new Set(["missed", "answered"]));
  });

  it("gives every record a valid uid, used once", () => {
    const uids = [podium.locations, podium.users, podium.contacts, podium.conversations, podiumMessages, podium.calls, Object.values(podium.voicemails)].flat().map((row) => row.uid as string);
    for (const uid of uids) expect(uid).toMatch(UUID);
    expect(new Set(uids).size).toBe(uids.length);
  });

  it("links contacts to JobNimbus customers by name, phone and email; one link is out of date", () => {
    const linked = podium.contacts.filter((row) => jnidOf(row) !== undefined);
    const stale: unknown[] = [];
    for (const contact of linked) {
      const row = contacts.get(jnidOf(contact)!)!;
      expect(row, String(contact.name)).toBeDefined();
      expect(contact.name).toBe(row.display_name);
      const identifiers = (contact.channels as Row[]).map((channel) => channel.identifier);
      expect(identifiers).toEqual([`+1${row.mobile_phone ?? row.work_phone}`, row.email]);
      if (row.is_active === false) stale.push(contact.name);
    }
    expect(stale).toHaveLength(1);
    expect(podium.contacts.length - linked.length).toBe(2);
  });

  it("has exactly one opted-out channel, and no message to it after the opt-out", () => {
    const channels = podium.contacts.flatMap((row) => row.channels as Row[]).filter((row) => row.transactionalOptedOutAt !== null);
    expect(channels).toHaveLength(1);
    const conversation = podium.conversations.find((row) => (row.channel as Row).identifier === channels[0]!.identifier)!;
    const last = podium.messages[conversation.uid as string]!.at(-1)!;
    expect(last).toMatchObject({ body: "STOP", createdAt: channels[0]!.transactionalOptedOutAt });
  });

  it("points every reference at a record that exists", () => {
    const uidsOf = (rows: Row[]) => new Set(rows.map((row) => row.uid));
    const [locations, people, contactUids, conversations] = [uidsOf(podium.locations), uidsOf(podium.users), uidsOf(podium.contacts), uidsOf(podium.conversations)];
    const identifiers = new Set(podium.contacts.flatMap((row) => (row.channels as Row[]).map((channel) => channel.identifier)));
    expect(new Set(Object.keys(podium.messages))).toEqual(conversations);
    for (const row of podium.conversations) {
      expect(locations.has(row.locationUid)).toBe(true);
      expect(identifiers.has((row.channel as Row).identifier)).toBe(true);
      for (const uid of row.assigneeUids as string[]) expect(people.has(uid)).toBe(true);
    }
    for (const row of podiumMessages) if (row.senderUid !== null) expect(people.has(row.senderUid)).toBe(true);
    for (const row of podium.calls) {
      expect(contactUids.has((row.contact as Row).uid)).toBe(true);
      if (row.conversationUid !== null) expect(conversations.has(row.conversationUid)).toBe(true);
      if (row.userUid !== null) expect(people.has(row.userUid)).toBe(true);
      expect(Boolean(podium.voicemails[row.uid as string])).toBe(row.hasVoicemail);
    }
  });

  it.each([
    ["10:30", WEDNESDAY], ["05:10", Date.UTC(2026, 11, 16, 10, 10)], ["23:50", Date.UTC(2026, 11, 17, 4, 50)],
  ])("keeps messages in order and nothing in the future when it starts at %s", (_label, start) => {
    const account = buildPodiumDataset(start, buildDemoDataset(start));
    for (const [path, value] of strings(account)) {
      if (ISO.test(value)) expect(Date.parse(value), path).toBeLessThanOrEqual(start);
    }
    for (const rows of Object.values(account.messages)) {
      const times = rows.map((row) => Date.parse(row.createdAt as string));
      expect(times).toEqual([...times].sort((a, b) => a - b));
    }
    for (const row of account.conversations) expect(row.lastItemAt).toBe(account.messages[row.uid as string]!.at(-1)!.createdAt);
  });

  it("is in plain English, with fictional phones, emails and places", () => {
    for (const [path, value] of strings(podium)) {
      expect(value, path).toMatch(/^[\x20-\x7E\n]*$/);
      expect(hasSpanish(value), `${path}: ${value}`).toBe(false);
      for (const [digits] of value.matchAll(/\+1\d{10}/g)) expect(digits, path).toMatch(/^\+155555501\d\d$/);
      for (const [phone] of value.matchAll(/\b\d{3}-\d{3}-\d{4}\b/g)) expect(phone, path).toMatch(/^555-555-01\d\d$/);
      for (const [, domain] of value.matchAll(/@([a-z0-9.-]+)/gi)) expect(domain, path).toMatch(/(^|\.)example(\.(com|net|org))?$/);
    }
  });
});
