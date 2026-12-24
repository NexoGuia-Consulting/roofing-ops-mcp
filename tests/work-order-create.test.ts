import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { JobNimbusApiError, safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { clearSharedSettingsCaches } from "../src/jobnimbus/settings.js";
import { serviceTechnicianNote, unconfirmedWorkOrderFields, workOrderDay } from "../src/jobnimbus/work-order-create.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { createServer } from "../src/server.js";

// Invented data only.
const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "work-order-test-secret" });
/** 2026-11-17 10:00 office time (EST). */
const NOW = Date.UTC(2026, 10, 17, 15, 0, 0);
const now = () => NOW;
const TODAY_US = "11/17/2026";
const MIDNIGHT = Date.UTC(2026, 10, 17, 5, 0, 0) / 1000;
const YESTERDAY = Date.UTC(2026, 10, 16, 5, 0, 0) / 1000;

const baseJob = {
  jnid: "job-1", number: "2001", name: "5 Example Road", record_type_name: "Retail", status_name: "Job Scheduled",
  is_active: true, customer: "acct01", primary: { id: "contact-1", name: "Test Owner" }, location: { id: 1 },
};

const roofWorkflow = (overrides: Record<string, unknown> = {}, statusOverrides: Record<string, unknown> = {}) => ({
  id: 40, object_type: "workorder", name: "Roofing", is_active: true,
  status: [
    { id: 401, name: "New", order: 1, is_active: true, ...statusOverrides },
    { id: 402, name: "Scheduled", order: 2, is_active: true },
    { id: 404, name: "Completed", order: 4, is_active: true },
  ],
  ...overrides,
});
const settingsWith = (roof: Record<string, unknown> | null) => ({
  workflows: [
    { id: 1, object_type: "job", name: "Retail", is_active: true, status: [{ id: 11, name: "Job Scheduled", order: 1, is_active: true }] },
    ...(roof ? [roof] : []),
    { id: 41, object_type: "workorder", name: "Siding", is_active: true, status: [{ id: 411, name: "New", order: 1, is_active: true }] },
  ],
});

const product = (jnid: string, name: string, item_type = "material", description = `${name} description`) =>
  ({ jnid, name, description, item_type, is_active: true, uoms: [{ uom: item_type === "labor" ? "Hours" : "Squares", labor: 0 }] });
const baseProducts = [
  product("p-shingle", "Architectural Shingles"),
  product("p-scope", "Roof Installation"),
  product("p-inactive", "Old Product"),
  product("p-labor-1", "Subcontractor Labor", "labor", "Miscellaneous labor"),
  product("p-labor-2", "SUBCONTRACTOR-LABOR", "labor", "Second labor product"),
].map((p) => (p.jnid === "p-inactive" ? { ...p, is_active: false } : p));

type Call = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> | undefined };
type Options = {
  job?: Record<string, unknown> | null;
  settings?: unknown;
  settingsStatus?: number;
  workOrders?: Record<string, unknown>[];
  workOrdersStatus?: number;
  /** Recent account work orders (template read). */
  recent?: Record<string, unknown>[];
  recentStatus?: number;
  estimates?: Record<string, unknown>[];
  estimatesStatus?: number;
  products?: Record<string, unknown>[];
  productsStatus?: number;
  postStatus?: number;
  postBody?: string;
  postResponse?: (body: Record<string, unknown>) => unknown;
  readBackStatus?: number;
  readBack?: (saved: Record<string, unknown>) => unknown;
};

function provider(options: Options = {}) {
  const calls: Call[] = [];
  let workOrders = options.workOrders ?? [];
  let saved: Record<string, unknown> | null = null;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const page = (rows: Record<string, unknown>[], query: URLSearchParams) => {
    const size = Number(query.get("size") ?? 100);
    const from = Number(query.get("from") ?? 0);
    return json({ count: rows.length, results: rows.slice(from, from + size) });
  };
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, query: u.searchParams, body });
    if (method === "GET" && path === "account/settings") return json(options.settings ?? settingsWith(roofWorkflow()), options.settingsStatus ?? 200);
    if (method === "GET" && path === "jobs/job-1") return options.job === null ? json({}, 404) : json(options.job ?? baseJob);
    if (method === "GET" && path === "v2/workorders" && !u.searchParams.has("filter")) {
      return options.recentStatus ? json({}, options.recentStatus) : page(options.recent ?? [{ jnid: "wo-r1", template_id: "tpl-1", is_active: true }], u.searchParams);
    }
    if (method === "GET" && path === "v2/workorders") return options.workOrdersStatus ? json({}, options.workOrdersStatus) : page(workOrders, u.searchParams);
    if (method === "GET" && path === "v2/estimates") return options.estimatesStatus ? json({}, options.estimatesStatus) : page(options.estimates ?? [], u.searchParams);
    if (method === "GET" && path === "v2/products") return options.productsStatus ? json({}, options.productsStatus) : page(options.products ?? baseProducts, u.searchParams);
    if (method === "POST" && path === "v2/workorders") {
      if (options.postStatus) return options.postBody !== undefined ? new Response(options.postBody, { status: options.postStatus }) : json({ message: "invalid" }, options.postStatus);
      // JobNimbus derives the all-day dates from date_start (they are not sent).
      saved = { ...body!, jnid: "wo-new", number: "9001", template_id: "tpl-1", attachment_id: "att-1", all_day_start_date: TODAY_US, all_day_end_date: TODAY_US };
      return json(options.postResponse ? options.postResponse(saved) : saved);
    }
    if (method === "GET" && path === "v2/workorders/wo-new") {
      if (options.readBackStatus) return json({}, options.readBackStatus);
      return json(options.readBack ? options.readBack(saved!) : saved);
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return {
    fetchMock, calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    setWorkOrders: (rows: Record<string, unknown>[]) => { workOrders = rows; },
  };
}

const fastRetry = { sleep: async () => {}, pauseMs: 0 };
const clientFor = (p: ReturnType<typeof provider>) => new JobNimbusClient(config, p.fetchMock, fastRetry);

class MemoryAudit implements AuditStore {
  private confirmations = new MemoryConfirmations();
  rows: Record<string, unknown>[] = [];
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1], detail: values[2] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

type Result = Record<string, unknown> & { status: string; draft_id?: string; warnings: string[] };
const tech = { job_id: "job-1", kind: "service_technician" as const, items: [{ name: "Leak repair", description: "Find and seal the leak at the chimney" }] };
const sub = { job_id: "job-1", kind: "subcontractor_payment" as const, items: [{ name: "Architectural Shingles" }], labor_amount: 2100, note: "Sub: Example Crew LLC\n20 SQ @ 100 = 2000\nTotal 2100.00" };
const pm = { job_id: "job-1", kind: "project_manager" as const, items: [{ name: "Roof Installation", description: "Tear off and replace the roof", quantity: 0 }], note: "Check the flashing\nCheck the vents" };

async function draftAndConfirm(client: JobNimbusClient, input: Record<string, unknown>): Promise<Result> {
  const draft = await client.createWorkOrder(input as never, now) as Result;
  expect(draft.status).toBe("draft_not_sent");
  return client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id } as never, now) as Promise<Result>;
}

beforeEach(() => clearSharedSettingsCaches());

describe("work order dates and the service technician form", () => {
  it("uses today in office time", () => {
    expect(workOrderDay(NOW)).toEqual({ iso: "2026-11-17", us: TODAY_US, start: MIDNIGHT });
    // 23:30 office time is still the same day, though it is the next day in UTC.
    expect(workOrderDay(Date.UTC(2026, 10, 18, 4, 30)).iso).toBe("2026-11-17");
  });

  const FORM = "SERVICE VISIT 11/17/2026\n\nARRIVED:\n\nLEFT:\n\nWORK DONE:\n\nNOTES:";

  it("keeps NOTES: with nothing after it when the note is missing or empty", () => {
    expect(serviceTechnicianNote(TODAY_US)).toBe(FORM);
    expect(serviceTechnicianNote(TODAY_US, "")).toBe(FORM);
    expect(serviceTechnicianNote(TODAY_US, "  \n\t \n ")).toBe(FORM);
  });

  it("puts a one-line note on the NOTES: line after one space", () => {
    expect(serviceTechnicianNote(TODAY_US, "Access code 1234")).toBe(`${FORM} Access code 1234`);
  });

  it("puts the first line of a multi-line note on the NOTES: line and the rest below", () => {
    expect(serviceTechnicianNote(TODAY_US, "Q-1\n*** Take photos ***")).toBe(
      "SERVICE VISIT 11/17/2026\n\nARRIVED:\n\nLEFT:\n\nWORK DONE:\n\nNOTES: Q-1\n*** Take photos ***",
    );
    expect(serviceTechnicianNote(TODAY_US, "Q-1\n\nCall first\nGate 1234")).toBe(`${FORM} Q-1\n\nCall first\nGate 1234`);
  });

  it("drops leading spaces and newlines so the note never starts with a double space or on the next line", () => {
    expect(serviceTechnicianNote(TODAY_US, "   Q-1")).toBe(`${FORM} Q-1`);
    expect(serviceTechnicianNote(TODAY_US, "\n\n  Q-1\n*** Take photos ***\n")).toBe(`${FORM} Q-1\n*** Take photos ***`);
    expect(serviceTechnicianNote(TODAY_US, "\t \r\nQ-1")).toBe(`${FORM} Q-1`);
  });
});

describe("jobnimbus_create_work_order drafts", () => {
  it("drafts a service technician work order without writing", async () => {
    const p = provider();
    const draft = await clientFor(p).createWorkOrder({ ...tech, items: [...tech.items, { name: "Architectural Shingles", description: "Replace missing shingles", quantity: 2 }] }, now) as Result;
    expect(draft).toMatchObject({
      status: "draft_not_sent",
      job: { jnid: "job-1", number: "2001", workflow: "Retail", status: "Job Scheduled", link: "https://app.jobnimbus.com/job/job-1/overview" },
      work_order: { kind: "service_technician", type: "Roofing", status: "New", date: "2026-11-17" },
      total: 0,
      note: serviceTechnicianNote(TODAY_US),
      same_day_work_orders: [],
    });
    expect(draft.draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    // Pinned: the content fingerprint of the same draft (same work order type and form) must not change.
    expect(draft.draft_id?.slice(0, 9)).toBe("d1b401cf0");
    expect(draft.lines).toEqual([
      { line: 1, source: "free", name: "Leak repair", description: "Find and seal the leak at the chimney", quantity: 1, uom: "Items", item_type: "material" },
      { line: 2, source: "catalog", name: "Architectural Shingles", description: "Replace missing shingles", quantity: 2, uom: "Squares", item_type: "material" },
    ]);
    expect(draft).not.toHaveProperty("signed_estimates");
    expect(p.writes()).toHaveLength(0);
  });

  it("starts a given note on the NOTES: line", async () => {
    const draft = await clientFor(provider()).createWorkOrder({ ...tech, note: "Customer home after 3pm" }, now) as Result;
    expect(draft.note).toBe(`${serviceTechnicianNote(TODAY_US)} Customer home after 3pm`);
  });

  it("drafts a subcontractor payment with a catalog work line and the first Subcontractor Labor", async () => {
    const draft = await clientFor(provider()).createWorkOrder(sub, now) as Result;
    expect(draft.status).toBe("draft_not_sent");
    expect(draft.total).toBe(2100);
    expect(draft.note).toBe(sub.note);
    expect(draft.lines).toEqual([
      { line: 1, source: "catalog", name: "Architectural Shingles", description: "Architectural Shingles description", quantity: 1, uom: "Squares", item_type: "material" },
      { line: 2, source: "catalog", name: "Subcontractor Labor", description: "Miscellaneous labor", quantity: 1, uom: "Hours", item_type: "labor", labor_amount: 2100 },
    ]);
  });

  it("drafts a subcontractor payment with a free work line", async () => {
    const draft = await clientFor(provider()).createWorkOrder({ ...sub, items: [{ name: "Metal roof", description: "Install standing seam panels" }] }, now) as Result;
    expect((draft.lines as Array<Record<string, unknown>>)[0]).toMatchObject({ source: "free", name: "Metal roof", uom: "Items", item_type: "material" });
  });

  it("matches product names loosely and skips inactive products", async () => {
    const draft = await clientFor(provider()).createWorkOrder({ ...tech, items: [{ name: "architectural   shingles", description: "x" }, { name: "Old Product", description: "y" }] }, now) as Result;
    expect((draft.lines as Array<Record<string, unknown>>).map((l) => [l.source, l.name])).toEqual([["catalog", "Architectural Shingles"], ["free", "Old Product"]]);
  });

  it("reads products across pages and picks the first Subcontractor Labor in catalog order", async () => {
    const filler = Array.from({ length: 150 }, (_, i) => product(`p-fill-${i}`, `Filler ${i}`));
    const p = provider({ products: [...filler, product("p-labor-b", "subcontractor labor", "labor", "First"), product("p-labor-a", "Subcontractor Labor", "labor", "Second"), product("p-shingle", "Architectural Shingles")] });
    const result = await draftAndConfirm(clientFor(p), sub);
    expect(result.status).toBe("created");
    const items = p.writes()[0]!.body!.items as Array<Record<string, unknown>>;
    expect(items[1]).toMatchObject({ jnid: "p-labor-b", name: "subcontractor labor", description: "First" });
    expect(p.calls.filter((c) => c.path === "v2/products").map((c) => c.query.get("from"))).toEqual(["0", "100", "0", "100"]);
  });
});

describe("jobnimbus_create_work_order input rules", () => {
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a service technician line without description", { ...tech, items: [{ name: "Leak repair" }] }, /every service_technician line needs a description/],
    ["a subcontractor payment without note", { ...sub, note: undefined }, /needs a note with the payment breakdown/],
    ["a subcontractor payment without amount", { ...sub, labor_amount: undefined }, /needs labor_amount/],
    ["an amount with three decimals", { ...sub, labor_amount: 10.005 }, /at most two decimals/],
    ["an amount over the limit", { ...sub, labor_amount: 1_000_001 }, /labor_amount/],
    ["two subcontractor lines", { ...sub, items: [{ name: "Architectural Shingles" }, { name: "Gutters", description: "x" }] }, /exactly one item/],
    ["Subcontractor Labor given as the work line", { ...sub, items: [{ name: "subcontractor-labor" }] }, /adds the Subcontractor Labor payment line itself/],
    ["labor_amount on another kind", { ...tech, labor_amount: 10 }, /only for subcontractor_payment/],
    ["a project manager without note", { ...pm, note: " " }, /needs a note with the points to check/],
    ["no items", { ...tech, items: [] }, /items/],
    ["51 items", { ...pm, items: Array.from({ length: 51 }, () => ({ name: "Roof Installation" })) }, /items/],
    ["a quantity over 10,000", { ...pm, items: [{ name: "Roof Installation", quantity: 10_001 }] }, /quantity/],
    ["an unknown field", { ...tech, owners: ["u-1"] }, /Unrecognized key/],
    ["confirm without draft_id", { ...tech, confirm: true }, /needs the draft_id/],
  ];
  it.each(cases)("refuses %s before any read", async (_label, input, message) => {
    const p = provider();
    const error = await clientFor(p).createWorkOrder(input as never, now).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobNimbusApiError);
    expect(safeJobNimbusErrorMessage(error)).toMatch(message);
    expect(safeJobNimbusErrorMessage(error)).toContain("No write was sent");
    expect(p.calls).toHaveLength(0);
  });

  it("refuses a free line without description", async () => {
    const p = provider();
    await expect(clientFor(p).createWorkOrder({ ...pm, items: [{ name: "Custom gutter guard" }] }, now)).rejects.toThrow(/not a catalog product, so the free line needs a description/);
    expect(p.writes()).toHaveLength(0);
  });

  it("uses the product's description for a catalog line given no description", async () => {
    const draft = await clientFor(provider()).createWorkOrder({ ...pm, items: [{ name: "Roof Installation" }] , acknowledge: ["no_signed_estimate"] }, now) as Result;
    expect((draft.lines as Array<Record<string, unknown>>)[0]).toMatchObject({ source: "catalog", description: "Roof Installation description", quantity: 1 });
  });
});

describe("jobnimbus_create_work_order blocks before any write", () => {
  const blocks: Array<[string, Options, RegExp]> = [
    ["a missing job", { job: null }, /the exact job could not be read/],
    ["an inactive job", { job: { ...baseJob, is_active: false } }, /the job is inactive/],
    ["a job without the account id", { job: { ...baseJob, customer: null } }, /JobNimbus account \(customer\) could not be read/],
    ["Roofing missing", { settings: settingsWith(null) }, /"Roofing" is missing.*Work order types: Siding/],
    ["Roofing inactive", { settings: settingsWith(roofWorkflow({ is_active: false })) }, /"Roofing" is inactive/],
    ["New missing", { settings: settingsWith(roofWorkflow({}, { name: "Fresh" })) }, /status "New" is missing.*Its statuses: Fresh, Scheduled, Completed/],
    ["New inactive", { settings: settingsWith(roofWorkflow({}, { is_active: false })) }, /status "New" is inactive/],
    ["settings unreadable", { settingsStatus: 500 }, /account settings could not be read/],
    ["work orders unreadable", { workOrdersStatus: 500 }, /work orders could not be read/],
    ["products unreadable", { productsStatus: 500 }, /product catalog could not be read in full/],
    ["no Subcontractor Labor", { products: baseProducts.filter((p) => !p.jnid.startsWith("p-labor")) }, /no active catalog product named "Subcontractor Labor"/],
  ];
  it.each(blocks)("%s gives an error and sends nothing", async (_label, options, message) => {
    const p = provider(options);
    const client = clientFor(p);
    const draft = await client.createWorkOrder(sub, now).catch((e: unknown) => e);
    expect(safeJobNimbusErrorMessage(draft)).toMatch(message);
    expect(safeJobNimbusErrorMessage(draft)).toContain("No write was sent");
    const confirm = await client.createWorkOrder({ ...sub, confirm: true, draft_id: "d00000000" }, now).catch((e: unknown) => e);
    expect(confirm).toBeInstanceOf(JobNimbusApiError);
    expect(p.writes()).toHaveLength(0);
  });

  it("blocks a project manager work order when the estimates are unreadable", async () => {
    const p = provider({ estimatesStatus: 500 });
    await expect(clientFor(p).createWorkOrder(pm, now)).rejects.toThrow(/estimates could not be read/);
    expect(p.writes()).toHaveLength(0);
  });

  function cutLinked(resource: "v2/workorders" | "v2/products" | "v2/estimates", kind: "short" | "empty" | "later") {
    const p = provider();
    const inner = p.fetchMock.getMockImplementation()!;
    p.fetchMock.mockImplementation(async (url, init) => {
      const u = new URL(String(url));
      const path = u.pathname.replace("/api1/", "");
      const method = init?.method ?? "GET";
      const linked = resource === "v2/workorders" ? path === "v2/workorders" && u.searchParams.has("filter") : path === resource;
      if (method === "GET" && linked) {
        const from = Number(u.searchParams.get("from") ?? 0);
        const size = Number(u.searchParams.get("size") ?? 100);
        const row = (id: string) => resource === "v2/products"
          ? product(id, id === "p-cut" ? "Architectural Shingles" : `Product ${id}`)
          : resource === "v2/estimates"
            ? { jnid: id, is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1", type: "job" }] }
            : { jnid: id, number: id, is_active: true, related: [{ id: "job-1", type: "job" }], all_day: true, all_day_start_date: "11/01/2026" };
        const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
        if (kind === "short") return json({ count: 5, results: [row("cut1")] });
        if (kind === "empty") return json({ count: 5, results: [] });
        if (from === 0) return json({ count: size + 5, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) });
        return json({ count: size + 5, results: [row("later")] });
      }
      return inner(url, init);
    });
    return p;
  }

  function lastLinked(resource: "v2/workorders" | "v2/products" | "v2/estimates", kind: "last" | "empty_last") {
    const p = provider({ estimates: [{ jnid: "est-1", number: "11", status_name: "Invoiced", is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1", type: "job" }] }] });
    const inner = p.fetchMock.getMockImplementation()!;
    p.fetchMock.mockImplementation(async (url, init) => {
      const u = new URL(String(url));
      const path = u.pathname.replace("/api1/", "");
      const method = init?.method ?? "GET";
      const linked = resource === "v2/workorders" ? path === "v2/workorders" && u.searchParams.has("filter") : path === resource;
      if (method === "GET" && linked) {
        const from = Number(u.searchParams.get("from") ?? 0);
        const size = Number(u.searchParams.get("size") ?? 100);
        const row = (id: string) => resource === "v2/products"
          ? product(id, id === "f0" || id === "last" ? "Roof Installation" : `Product ${id}`)
          : resource === "v2/estimates"
            ? { jnid: id, is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1", type: "job" }] }
            : { jnid: id, number: id, is_active: true, related: [{ id: "job-1", type: "job" }], all_day: true, all_day_start_date: "11/01/2026" };
        const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
        if (kind === "last") {
          if (from === 0) return json({ count: size + 1, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) });
          return json({ count: size + 1, results: [row("last")] });
        }
        if (from === 0) return json({ results: Array.from({ length: size }, (_, i) => row(`f${i}`)) });
        return json({ count: size, results: [] });
      }
      return inner(url, init);
    });
    return p;
  }

  it.each([
    ["v2/workorders", "last", tech],
    ["v2/workorders", "empty_last", tech],
    ["v2/products", "last", tech],
    ["v2/products", "empty_last", tech],
    ["v2/estimates", "last", pm],
    ["v2/estimates", "empty_last", pm],
  ] as const)("a valid %s %s page still drafts", async (resource, kind, input) => {
    const p = lastLinked(resource, kind);
    expect((await clientFor(p).createWorkOrder(input, now) as Result).status).toBe("draft_not_sent");
    expect(p.writes()).toHaveLength(0);
  });

  it.each([
    ["v2/workorders", "short", tech],
    ["v2/workorders", "empty", tech],
    ["v2/workorders", "later", tech],
    ["v2/products", "short", tech],
    ["v2/products", "empty", tech],
    ["v2/products", "later", tech],
    ["v2/estimates", "short", pm],
    ["v2/estimates", "empty", pm],
    ["v2/estimates", "later", pm],
  ] as const)("a %s %s cut page blocks the draft and sends no POST", async (resource, kind, input) => {
    const p = cutLinked(resource, kind);
    const message = resource === "v2/workorders"
      ? "Work order blocked: the job's work orders could not be read, so a work order for today could not be ruled out. No write was sent; retry."
      : resource === "v2/estimates"
        ? "Work order blocked: the job's estimates could not be read, so the signed estimate was not checked. No write was sent; retry."
        : "Work order blocked: the JobNimbus product catalog could not be read in full, so the lines could not be matched to products. No write was sent; retry.";
    await expect(clientFor(p).createWorkOrder({ ...input, acknowledge: ["same_day_work_order"] }, now)).rejects.toThrow(message);
    expect(p.writes()).toHaveLength(0);
  });

  it("blocks confirmation of an earlier draft when the job's work orders come back as a cut page", async () => {
    const p = provider();
    const client = clientFor(p);
    const draft = await client.createWorkOrder(tech, now) as Result;
    expect(draft.status).toBe("draft_not_sent");
    const inner = p.fetchMock.getMockImplementation()!;
    p.fetchMock.mockImplementation(async (url, init) => {
      const u = new URL(String(url));
      const path = u.pathname.replace("/api1/", "");
      if ((init?.method ?? "GET") === "GET" && path === "v2/workorders" && u.searchParams.has("filter")) {
        return new Response(JSON.stringify({ count: 5, results: [] }), { status: 200 });
      }
      return inner(url, init);
    });
    await expect(client.createWorkOrder({ ...tech, confirm: true, draft_id: draft.draft_id }, now)).rejects.toThrow(/work orders could not be read/);
    expect(p.writes()).toHaveLength(0);
  });

  it.each([
    ["v2/products", tech, /product catalog could not be read/],
    ["v2/estimates", pm, /estimates could not be read/],
  ] as const)("blocks confirmation of an earlier draft when %s comes back as a cut page", async (resource, input, message) => {
    const p = provider(resource === "v2/estimates"
      ? { estimates: [{ jnid: "est-1", number: "11", status_name: "Invoiced", is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1", type: "job" }] }] }
      : {});
    const client = clientFor(p);
    const draft = await client.createWorkOrder(input, now) as Result;
    expect(draft.status).toBe("draft_not_sent");
    const inner = p.fetchMock.getMockImplementation()!;
    p.fetchMock.mockImplementation(async (url, init) => {
      const u = new URL(String(url));
      const path = u.pathname.replace("/api1/", "");
      if ((init?.method ?? "GET") === "GET" && path === resource) {
        return new Response(JSON.stringify({ count: 5, results: [] }), { status: 200 });
      }
      return inner(url, init);
    });
    await expect(client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id }, now)).rejects.toThrow(message);
    expect(p.writes()).toHaveLength(0);
  });

  it("does not read estimates for other kinds", async () => {
    const p = provider({ estimatesStatus: 500 });
    expect((await clientFor(p).createWorkOrder(tech, now) as Result).status).toBe("draft_not_sent");
    expect(p.calls.some((c) => c.path === "v2/estimates")).toBe(false);
  });
});

describe("jobnimbus_create_work_order questions", () => {
  const signed = { jnid: "est-1", number: "11", status_name: "Invoiced", is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1", type: "job" }] };

  it("drafts a project manager work order when the job has a signed estimate", async () => {
    const p = provider({ estimates: [{ ...signed, signature_status: "", date_signed: MIDNIGHT }] });
    const draft = await clientFor(p).createWorkOrder(pm, now) as Result;
    expect(draft).toMatchObject({ status: "draft_not_sent", signed_estimates: [{ jnid: "est-1", number: "11", status: "Invoiced" }] });
    const estimateCall = p.calls.find((c) => c.path === "v2/estimates")!;
    expect(JSON.parse(estimateCall.query.get("filter")!)).toEqual({ must: [{ term: { "related.id": "job-1" } }, { term: { is_active: true } }] });
  });

  it("asks when no signed estimate is found, then drafts with acknowledge", async () => {
    const unsigned = [
      { ...signed, signature_status: "Not Signed" },
      { ...signed, jnid: "est-2", is_active: false },
      { ...signed, jnid: "est-3", related: [{ id: "job-9", type: "job" }] },
    ];
    const p = provider({ estimates: unsigned });
    const client = clientFor(p);
    const asked = await client.createWorkOrder(pm, now) as Result;
    expect(asked.status).toBe("needs_user_answer");
    expect(asked).not.toHaveProperty("draft_id");
    expect(asked.questions).toEqual([expect.objectContaining({ code: "no_signed_estimate", question: expect.stringContaining("No signed estimate") })]);
    expect((asked.draft as Record<string, unknown>).signed_estimates).toEqual([]);
    const refused = await client.createWorkOrder({ ...pm, confirm: true, draft_id: "d00000000" }, now) as Result;
    expect(refused.status).toBe("needs_user_answer");
    const result = await draftAndConfirm(client, { ...pm, acknowledge: ["no_signed_estimate"] });
    expect(result.status).toBe("created");
    expect(p.writes()).toHaveLength(1);
  });

  it("asks when a work order is already dated today, then drafts with acknowledge", async () => {
    const p = provider({ workOrders: [
      { jnid: "wo-1", number: "501", status_name: "Scheduled", is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1", type: "job" }] },
      { jnid: "wo-2", number: "502", status_name: "New", is_active: true, all_day: false, date_start: YESTERDAY, related: [{ id: "job-1", type: "job" }] },
    ] });
    const client = clientFor(p);
    const asked = await client.createWorkOrder(tech, now) as Result;
    expect(asked.status).toBe("needs_user_answer");
    expect(asked.questions).toEqual([{ code: "same_day_work_order", question: expect.stringContaining("1 active work order dated today: #501 (Scheduled)") }]);
    expect((asked.draft as Record<string, unknown>).same_day_work_orders).toEqual([{ jnid: "wo-1", number: "501", status: "Scheduled" }]);
    const filter = JSON.parse(p.calls.find((c) => c.path === "v2/workorders")!.query.get("filter")!);
    expect(filter).toEqual({ must: [{ term: { "related.id": "job-1" } }, { term: { is_active: true } }] });
    const result = await draftAndConfirm(client, { ...tech, acknowledge: ["same_day_work_order"] });
    expect(result.status).toBe("created");
  });

  it("does not ask for work orders on other days, inactive ones or other jobs' (filters re-checked locally)", async () => {
    const p = provider({ workOrders: [
      { jnid: "wo-1", number: "501", is_active: true, all_day: true, all_day_start_date: "11/16/2026", related: [{ id: "job-1" }] },
      { jnid: "wo-2", number: "502", is_active: false, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1" }] },
      { jnid: "wo-3", number: "503", is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-2" }] },
    ] });
    const draft = await clientFor(p).createWorkOrder(tech, now) as Result;
    expect(draft.status).toBe("draft_not_sent");
    expect(draft.warnings).toEqual([]);
  });

  it("asks both questions at once", async () => {
    const p = provider({ workOrders: [{ jnid: "wo-1", number: "501", is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1" }] }] });
    const asked = await clientFor(p).createWorkOrder({ ...pm, acknowledge: [] }, now) as Result;
    expect((asked.questions as Array<{ code: string }>).map((q) => q.code)).toEqual(["same_day_work_order", "no_signed_estimate"]);
  });
});

describe("jobnimbus_create_work_order confirmed write", () => {
  it("sends one POST with only the listed fields, then verifies the read-back", async () => {
    const p = provider();
    const result = await draftAndConfirm(clientFor(p), sub);
    expect(p.writes()).toHaveLength(1);
    const post = p.writes()[0]!;
    expect(post).toMatchObject({ method: "POST", path: "v2/workorders" });
    expect(Object.keys(post.body!).sort()).toEqual([
      "all_day", "all_day_end_date", "all_day_start_date", "customer", "customer_note", "date_end", "date_start", "internal_note",
      "is_active", "items", "location", "record_type", "record_type_name", "related", "sections", "status", "status_name",
      "template_id", "total_line_item_cost", "total_line_item_price", "type",
    ]);
    expect(post.body).toEqual({
      type: "workorder", customer: "acct01", related: [{ id: "job-1", type: "job" }], location: { id: 1 },
      record_type: 40, record_type_name: "Roofing", status: 401, status_name: "New", is_active: true, all_day: true,
      all_day_start_date: "2026-11-17", all_day_end_date: "2026-11-17", date_start: MIDNIGHT, date_end: MIDNIGHT,
      customer_note: sub.note, internal_note: sub.note, sections: [],
      items: [
        { jnid: "p-shingle", name: "Architectural Shingles", description: "Architectural Shingles description", quantity: 1, price: 0, cost: 0, amount: 0, uom: "Squares", item_type: "material", labor: null, photos: [] },
        { jnid: "p-labor-1", name: "Subcontractor Labor", description: "Miscellaneous labor", quantity: 1, price: 0, cost: 0, amount: 0, uom: "Hours", item_type: "labor", labor: { price: 2100, cost: 2100, amount: 2100 }, photos: [] },
      ],
      total_line_item_cost: 2100, total_line_item_price: 2100, template_id: "tpl-1",
    });
    for (const field of ["owners", "subcontractors", "sales_rep", "jnid", "number", "recid", "guid", "attachment_id", "created_by", "date_created", "date_updated"]) {
      expect(post.body).not.toHaveProperty(field);
    }
    expect(result).toMatchObject({
      status: "created", verified: true, jnid: "wo-new", number: "9001", pdf_attached: true,
      saved_totals: { total_line_item_price: 2100, total_line_item_cost: 2100 },
      job: { link: "https://app.jobnimbus.com/job/job-1/overview" },
    });
    expect(result.warnings).toEqual([]);
  });

  it("sends a free line without jnid, and a service technician note in both notes", async () => {
    const p = provider();
    await draftAndConfirm(clientFor(p), { ...tech, note: "Ring twice" });
    const body = p.writes()[0]!.body!;
    expect(body.items).toEqual([{ name: "Leak repair", description: "Find and seal the leak at the chimney", quantity: 1, price: 0, cost: 0, amount: 0, uom: "Items", item_type: "material", labor: null, photos: [] }]);
    expect(body.customer_note).toBe(`${serviceTechnicianNote(TODAY_US)} Ring twice`);
    expect(body.internal_note).toBe(body.customer_note);
    expect(body).toMatchObject({ total_line_item_cost: 0, total_line_item_price: 0 });
  });

  it("saves a multi-line service technician note exactly as the approved draft showed it", async () => {
    const p = provider();
    const input = { ...tech, note: "  Q-1\n*** Take photos ***" };
    const client = clientFor(p);
    const draft = await client.createWorkOrder(input, now) as Result;
    expect(draft.note).toBe("SERVICE VISIT 11/17/2026\n\nARRIVED:\n\nLEFT:\n\nWORK DONE:\n\nNOTES: Q-1\n*** Take photos ***");
    await client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id } as never, now);
    const body = p.writes()[0]!.body!;
    expect(body.customer_note).toBe(draft.note);
    expect(body.internal_note).toBe(draft.note);
  });

  it("sends project manager lines as given, quantity 0 included", async () => {
    const p = provider({ estimates: [{ jnid: "est-1", is_active: true, signature_status: "Fully Signed", related: [{ id: "job-1" }] }] });
    await draftAndConfirm(clientFor(p), pm);
    expect((p.writes()[0]!.body!.items as Array<Record<string, unknown>>)[0]).toMatchObject({ jnid: "p-scope", description: "Tear off and replace the roof", quantity: 0 });
  });

  it("sends no location (with a warning) when the job has none", async () => {
    const p = provider({ job: { ...baseJob, location: null } });
    const result = await draftAndConfirm(clientFor(p), tech);
    expect(p.writes()[0]!.body).not.toHaveProperty("location");
    expect(result.warnings).toEqual([expect.stringContaining("no location")]);
  });

  it("refuses a stale draft_id with the new draft", async () => {
    const p = provider();
    const client = clientFor(p);
    const draft = await client.createWorkOrder(tech, now) as Result;
    const changed = await client.createWorkOrder({ ...tech, items: [{ name: "Leak repair", description: "Other text" }], confirm: true, draft_id: draft.draft_id }, now) as Result;
    expect(changed.status).toBe("blocked_changed_since_draft");
    expect(changed.draft_id).not.toBe(draft.draft_id);
    const nextDay = await client.createWorkOrder({ ...tech, confirm: true, draft_id: draft.draft_id }, () => NOW + 86_400_000) as Result;
    expect(nextDay.status).toBe("blocked_changed_since_draft");
    expect(p.writes()).toHaveLength(0);
  });

  it("refuses the confirm when another work order was added for today after the acknowledged draft", async () => {
    const today = (jnid: string) => ({ jnid, number: jnid, is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1" }] });
    const p = provider({ workOrders: [today("wo-1")] });
    const client = clientFor(p);
    const input = { ...tech, acknowledge: ["same_day_work_order" as const] };
    const draft = await client.createWorkOrder(input, now) as Result;
    p.setWorkOrders([today("wo-1"), today("wo-2")]);
    const result = await client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id }, now) as Result;
    expect(result.status).toBe("blocked_changed_since_draft");
    expect(p.writes()).toHaveLength(0);
  });

  it("asks again on confirm when a work order was added for today after an unacknowledged draft", async () => {
    const p = provider();
    const client = clientFor(p);
    const draft = await client.createWorkOrder(tech, now) as Result;
    p.setWorkOrders([{ jnid: "wo-1", is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1" }] }]);
    expect((await client.createWorkOrder({ ...tech, confirm: true, draft_id: draft.draft_id }, now) as Result).status).toBe("needs_user_answer");
    expect(p.writes()).toHaveLength(0);
  });

  it("reports a read-back that does not match as warnings, never retried", async () => {
    const p = provider({
      readBack: (saved) => ({
        ...saved, status_name: "Scheduled", internal_note: "", template_id: "", attachment_id: null,
        items: (saved.items as Array<Record<string, unknown>>).map((item) => (item.item_type === "labor" ? { ...item, labor: { price: 425.05, cost: 425.05 } } : item)),
      }),
    });
    const result = await draftAndConfirm(clientFor(p), sub);
    expect(result).toMatchObject({ status: "created", verified: false, pdf_attached: false });
    const text = result.warnings.join(" | ");
    for (const field of ["status", "labor amount", "internal note"]) expect(text).toContain(`does not show the expected ${field}`);
    expect(text).not.toContain("expected customer note");
    expect(text).toContain("no template_id");
    expect(p.writes()).toHaveLength(1);
  });

  it("sends the all-day dates as ISO, accepts them read back in either format, and warns when they are missing", async () => {
    const iso = provider({ readBack: (saved) => ({ ...saved, all_day_start_date: "2026-11-17" }) });
    expect((await draftAndConfirm(clientFor(iso), tech)).verified).toBe(true);
    expect(iso.writes()[0]!.body).toMatchObject({ all_day: true, all_day_start_date: "2026-11-17", all_day_end_date: "2026-11-17", date_start: MIDNIGHT, date_end: MIDNIGHT });
    clearSharedSettingsCaches();
    const p = provider({ readBack: (saved) => ({ ...saved, all_day_start_date: "" }) });
    const result = await draftAndConfirm(clientFor(p), tech);
    expect(result.verified).toBe(false);
    expect(result.warnings).toEqual([expect.stringContaining("does not show the expected all-day date")]);
  });

  it("reports a failed read-back as unverified", async () => {
    const p = provider({ readBackStatus: 500 });
    const result = await draftAndConfirm(clientFor(p), tech);
    expect(result).toMatchObject({ status: "created", verified: false, jnid: "wo-new", number: "9001" });
    expect(result.warnings).toEqual([expect.stringContaining("could not be read back")]);
    expect(p.writes()).toHaveLength(1);
  });

  it("reports a create response without an ID as unverified", async () => {
    const p = provider({ postResponse: () => ({}) });
    const result = await draftAndConfirm(clientFor(p), tech);
    expect(result).toMatchObject({ status: "created", verified: false, jnid: null });
    expect(p.calls.some((c) => c.path === "v2/workorders/wo-new")).toBe(false);
  });

  it("sends the template of the most recent work order", async () => {
    const p = provider({ recent: [{ jnid: "wo-r2", template_id: "tpl-new" }, { jnid: "wo-r1", template_id: "tpl-1" }] });
    const result = await draftAndConfirm(clientFor(p), tech);
    expect(p.writes()[0]!.body!.template_id).toBe("tpl-new");
    expect(result.warnings).toEqual([expect.stringContaining("2 different templates")]);
    const recent = p.calls.find((c) => c.path === "v2/workorders" && !c.query.has("filter"))!;
    expect(Object.fromEntries(recent.query)).toMatchObject({ sort_field: "date_created", sort_direction: "desc", size: "20" });
  });

  it("blocks when the template cannot be found or read", async () => {
    for (const options of [{ recent: [{ jnid: "wo-r1", template_id: "" }] }, { recentStatus: 500 }] as Options[]) {
      clearSharedSettingsCaches();
      const p = provider(options);
      await expect(clientFor(p).createWorkOrder(tech, now)).rejects.toThrow(/work order template is unknown. No write was sent/);
      expect(p.writes()).toHaveLength(0);
    }
  });

  it("summarizes rejected work orders without quoting JSON, HTML or the key", async () => {
    const key = config.jobNimbusApiKey;
    const p = provider({ postStatus: 422, postBody: JSON.stringify({ message: `Validation failed for ${key}`, errors: { template: ["is not allowed"] } }) });
    const error = await draftAndConfirm(clientFor(p), tech).catch((e: unknown) => e);
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("Provider diagnostic: request validation failed.");
    expect(message).not.toMatch(/Validation failed for|template: is not allowed/);
    expect(message).not.toContain(key);
    const long = provider({ postStatus: 400, postBody: `<html><body>${"x ".repeat(400)}</body></html>` });
    clearSharedSettingsCaches();
    const longMessage = safeJobNimbusErrorMessage(await draftAndConfirm(clientFor(long), tech).catch((e: unknown) => e));
    expect(longMessage).not.toContain("x x");
    expect(longMessage.length).toBeLessThanOrEqual(300);
    clearSharedSettingsCaches();
    const empty = provider({ postStatus: 422, postBody: "" });
    expect(safeJobNimbusErrorMessage(await draftAndConfirm(clientFor(empty), tech).catch((e: unknown) => e))).toContain("JobNimbus rejected the work order with HTTP 422");
  });

  it("keeps JobNimbus's text out of the audit row and out of other writes' errors", async () => {
    const audit = new MemoryAudit();
    const p = provider({ postStatus: 422, postBody: JSON.stringify({ message: "Customer Jane Example is not valid" }) });
    const client = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    await expect(draftAndConfirm(client, tech)).rejects.toThrow();
    expect(audit.rows).toEqual([expect.objectContaining({ action: "create_work_order", outcome: "failed" })]);
    expect(JSON.stringify(audit.rows)).not.toContain("Jane Example");
    const rejected = new JobNimbusApiError("Customer Jane Example is not valid", 422, undefined, false, true);
    expect(safeJobNimbusErrorMessage(rejected)).not.toContain("Jane Example");
  });

  it("reads the job with the account id and sends it as customer, never the contact", async () => {
    const p = provider();
    await draftAndConfirm(clientFor(p), tech);
    expect(p.calls.find((c) => c.path === "jobs/job-1")!.query.get("fields")).toContain("customer");
    expect(p.writes()[0]!.body!.customer).toBe("acct01");
    expect(JSON.stringify(p.writes()[0]!.body)).not.toContain("contact-1");
  });

  it("names the work order field JobNimbus rejects", async () => {
    const { providerDiagnostic } = await import("../src/jobnimbus/errors.js");
    expect(providerDiagnostic(JSON.stringify({ errors: { customer: ["is invalid"] } }), "k")).toBe("Provider diagnostic: request validation failed. The error mentions customer.");
    expect(providerDiagnostic(JSON.stringify({ message: "items[0].labor is not valid" }), "k")).toBe("Provider diagnostic: request validation failed. The error mentions items, labor.");
    expect(providerDiagnostic(JSON.stringify({ message: "uom is required for each item" }), "k")).toBe("Provider diagnostic: a required field is missing. The error mentions uom.");
  });

  it("says nothing was created when JobNimbus rejects the POST", async () => {
    const p = provider({ postStatus: 422 });
    const error = await draftAndConfirm(clientFor(p), tech).catch((e: unknown) => e);
    const message = safeJobNimbusErrorMessage(error);
    expect(message).toContain("rejected the work order with HTTP 422, so no work order was created");
    expect((error as JobNimbusApiError).writeOutcomeUnknown).toBe(false);
    expect(p.writes()).toHaveLength(1);
  });

  it("says the outcome is unknown when the POST is unconfirmed", async () => {
    for (const status of [502, 429, 408]) {
      clearSharedSettingsCaches();
      const p = provider({ postStatus: status });
      const error = await draftAndConfirm(clientFor(p), tech).catch((e: unknown) => e);
      const message = safeJobNimbusErrorMessage(error);
      expect(message).toContain(`could not be confirmed (HTTP ${status}): it may or may not exist`);
      expect(message).toContain("Look for a new work order on the job");
      expect(message).toContain("do not automatically repeat");
      expect((error as JobNimbusApiError).writeOutcomeUnknown).toBe(true);
      expect(p.writes()).toHaveLength(1);
    }
  });

  it("names every field when a read-back is not a work order", () => {
    expect(unconfirmedWorkOrderFields({}, null)).toEqual(["type", "status", "job link", "items", "labor amount", "customer note", "internal note", "date", "all-day date"]);
  });
});

describe("jobnimbus_create_work_order audit", () => {
  it("audits only the confirmed POST, with no item text, note or amount", async () => {
    const audit = new MemoryAudit();
    const p = provider({ workOrders: [{ jnid: "wo-1", is_active: true, all_day: true, all_day_start_date: TODAY_US, related: [{ id: "job-1" }] }] });
    const client = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    expect((await client.createWorkOrder(sub, now) as Result).status).toBe("needs_user_answer");
    const input = { ...sub, acknowledge: ["same_day_work_order" as const] };
    const draft = await client.createWorkOrder(input, now) as Result;
    expect((await client.createWorkOrder({ ...input, confirm: true, draft_id: "d00000000" }, now) as Result).status).toBe("blocked_changed_since_draft");
    await expect(client.createWorkOrder({ ...input, items: [{ name: "Nope" }] }, now)).rejects.toThrow();
    expect(audit.rows).toHaveLength(0);
    await client.createWorkOrder({ ...input, confirm: true, draft_id: draft.draft_id }, now);
    expect(audit.rows).toEqual([{ id: expect.any(String), action: "create_work_order", target_id: "job-1", outcome: "ok", detail: null }]);
    expect(JSON.stringify(audit.rows)).not.toMatch(/2100|Example Crew|Shingle/);
  });

  it("records unconfirmed and failed outcomes", async () => {
    for (const [status, outcome] of [[502, "unconfirmed"], [400, "failed"]] as const) {
      clearSharedSettingsCaches();
      const audit = new MemoryAudit();
      const client = new AuditingJobNimbusClient(config, provider({ postStatus: status }).fetchMock, audit, "ops@summit-roofing.example");
      await expect(draftAndConfirm(client, tech)).rejects.toThrow();
      expect(audit.rows).toEqual([expect.objectContaining({ action: "create_work_order", target_id: "job-1", outcome })]);
    }
  });
});

describe("jobnimbus_create_work_order over MCP", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(profileConfig: AppConfig, fetchMock: typeof fetch) {
    const server = createServer(profileConfig, fetchMock);
    const client = new Client({ name: "work-order-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("is registered on ops with a short description, and absent on readonly", async () => {
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS] }, provider().fetchMock);
    const tool = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_create_work_order");
    expect(tool).toBeDefined();
    expect(tool!.description!.length).toBeLessThan(600);
    expect(tool!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(Object.keys(tool!.inputSchema.properties ?? {}).sort()).toEqual(["acknowledge", "confirm", "draft_id", "items", "job_id", "kind", "labor_amount", "note"]);
    expect(ops.getInstructions()).toContain("jobnimbus_create_work_order");
    const readonly = await connect({ ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] }, provider().fetchMock);
    expect((await readonly.listTools()).tools.some((t) => t.name === "jobnimbus_create_work_order")).toBe(false);
  });

  it("returns a draft, and an error result on bad input", async () => {
    const p = provider();
    const client = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] }, p.fetchMock);
    const draft = await client.callTool({ name: "jobnimbus_create_work_order", arguments: tech });
    expect(JSON.parse((draft.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ status: "draft_not_sent", work_order: { type: "Roofing", status: "New" } });
    const bad = await client.callTool({ name: "jobnimbus_create_work_order", arguments: { ...sub, labor_amount: undefined } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain("needs labor_amount");
    expect(p.writes()).toHaveLength(0);
  });
});
