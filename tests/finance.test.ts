import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";

const config: AppConfig = {
  jobNimbusApiKey: "finance-test-key-never-returned",
  jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
  requestTimeoutMs: 1_000,
  maxResponseBytes: 16_384,
  maxPageSize: 100,
  permissionProfile: "ops",
  allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS],
  allowlistOverride: false,
};

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const job = (id: string) => ({ id, type: "job", name: "Doe / Roof", number: "9104" });
const urlOf = (call: unknown[]) => new URL(String(call[0]));
const filterOf = (call: unknown[]) => JSON.parse(urlOf(call).searchParams.get("filter") ?? "null");

function clientWith(handler: (url: URL) => unknown) {
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => json(handler(new URL(String(input)))));
  return { client: new JobNimbusClient(config, fetchMock), fetchMock };
}

describe("finance list tools", () => {
  it("lists estimates for one job with a fixed related.id + is_active filter", async () => {
    const { client, fetchMock } = clientWith(() => ({
      count: 1,
      results: [{ jnid: "est1", type: "estimate", number: "EST-1", status_name: "Approved", is_active: true, related: [job("job1")], subtotal: "1000", tax: 70, total: 1070, esigned: true, items: [{ name: "Shingles" }] }],
    }));
    const result = await client.listFinance("estimates", { job_id: "job1" });
    const call = fetchMock.mock.calls[0]!;
    expect(urlOf(call).pathname).toBe("/api1/v2/estimates");
    expect(urlOf(call).searchParams.get("size")).toBe("10");
    expect(filterOf(call)).toEqual({ must: [{ term: { "related.id": "job1" } }, { term: { is_active: true } }] });
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("GET");
    expect(result).toMatchObject({ kind: "estimates", job_id: "job1", returned: 1, total_matches: 1, incomplete: false, dropped_out_of_scope: 0 });
    expect(result.results[0]).toMatchObject({ jnid: "est1", number: "EST-1", subtotal: 1000, total: 1070, esigned: true });
    expect(result.results[0]).not.toHaveProperty("items");
  });

  it("drops records the provider returns outside the requested job and marks the page incomplete", async () => {
    const { client } = clientWith(() => ({
      count: 3,
      results: [
        { jnid: "inv1", is_active: true, related: [job("job1")], total: 500, due: 100, status_name: "Sent", date_status_change: 1762444800 },
        { jnid: "inv2", is_active: true, related: [job("other")], total: 900 },
        { jnid: "inv3", is_active: false, related: [job("job1")], total: 50 },
      ],
    }));
    const result = await client.listFinance("invoices", { job_id: "job1" });
    expect(result.results.map((r) => r.jnid)).toEqual(["inv1"]);
    // When the invoice entered its current status (the sent date while it is still Sent).
    expect(result.results[0]).toMatchObject({ status_name: "Sent", date_status_change: 1762444800 });
    expect(result).toMatchObject({ dropped_out_of_scope: 2, incomplete: true, total_matches: null });
  });

  it("matches payments through the job's invoices", async () => {
    const { client, fetchMock } = clientWith((url) => {
      if (url.pathname === "/api1/v2/invoices") return { count: 1, results: [{ jnid: "inv1", is_active: true, related: [job("job1")] }] };
      if (url.pathname === "/api1/payments") return { count: 1, results: [{ jnid: "pay1", is_active: true, primary: { id: "inv1", type: "invoice" }, related: [{ id: "inv1", type: "invoice" }, { id: "c1", type: "contact" }], total: 500, date_payment: 1767225600, invoices: [{ invoice_id: "inv1", invoice_no: "9301-1", amount: 500 }] }] };
      throw new Error(`unexpected ${url.pathname}`);
    });
    const result = await client.listFinance("payments", { job_id: "job1" });
    expect(filterOf(fetchMock.mock.calls[1]!)).toEqual({ must: [{ terms: { "related.id": ["job1", "inv1"] } }, { term: { is_active: true } }] });
    expect(result).toMatchObject({ matched_via_invoice_ids: ["inv1"], returned: 1 });
    expect(result.results[0]).toMatchObject({ total: 500, applied_to_invoices: [{ invoice_id: "inv1", invoice_no: "9301-1", amount: 500 }] });
  });

  it("omits the filter for an unscoped page that includes inactive records and reports next_from", async () => {
    const { client, fetchMock } = clientWith(() => ({ count: 40, results: Array.from({ length: 5 }, (_, i) => ({ jnid: `wo${i}`, is_active: i !== 0 })) }));
    const result = await client.listFinance("workorders", { limit: 5, include_inactive: true });
    expect(urlOf(fetchMock.mock.calls[0]!).searchParams.has("filter")).toBe(false);
    expect(result).toMatchObject({ returned: 5, next_from: 5, incomplete: true, total_matches: 40 });
  });

  it("keeps the page bound even if the provider ignores size", async () => {
    const { client } = clientWith(() => ({ count: 30, results: Array.from({ length: 30 }, (_, i) => ({ jnid: `b${i}`, is_active: true })) }));
    const result = await client.listFinance("budgets", { limit: 3 });
    expect(result.returned).toBe(3);
    expect(result.incomplete).toBe(true);
  });

  it("rejects pages without valid record IDs, duplicates and invalid input", async () => {
    await expect(clientWith(() => ({ results: [{ jnid: "bad id" }] })).client.listFinance("estimates", {})).rejects.toThrow(/valid ID/);
    await expect(clientWith(() => ({ results: [{ jnid: "a" }, { jnid: "a" }] })).client.listFinance("estimates", {})).rejects.toThrow(/duplicate/);
    await expect(clientWith(() => ({ results: [] })).client.listFinance("estimates", { limit: 26 })).rejects.toThrow(/Invalid/);
    await expect(clientWith(() => ({ results: [] })).client.listFinance("estimates", { job_id: "../x" })).rejects.toThrow(/Invalid/);
  });

  it("filters products by name within the returned page and keeps pricing", async () => {
    const { client, fetchMock } = clientWith(() => ({ count: 2, results: [
      { jnid: "p1", name: "Ridge Vent", is_active: true, item_type: "material", uoms: [{ uom: "LF", material: { cost: 2, price: 4 }, labor: { cost: 1, price: 3 } }] },
      { jnid: "p2", name: "Drip Edge", is_active: true },
    ] }));
    const result = await client.listProducts({ query: "ridge" });
    expect(urlOf(fetchMock.mock.calls[0]!).pathname).toBe("/api1/v2/products");
    expect(result).toMatchObject({ query_scope: "returned_page_only", returned: 1 });
    expect(result.results[0]).toMatchObject({ name: "Ridge Vent", uoms: [{ uom: "LF", material: { cost: 2, price: 4 }, labor: { cost: 1, price: 3 } }] });
  });
});

describe("finance get tools", () => {
  it("reads one invoice with capped line items", async () => {
    const lineItems = Array.from({ length: 120 }, (_, i) => ({ name: `Item ${i}`, quantity: 1, price: 10, cost: 5, amount: 10 }));
    const { client, fetchMock } = clientWith(() => ({ jnid: "inv1", type: "invoice", total: 1200, total_paid: 200, due: 1000, date_status_change: 1762444800, items: lineItems, internal_note: "private" }));
    const result = await client.getFinance("invoices", { jnid: "inv1" });
    expect(urlOf(fetchMock.mock.calls[0]!).pathname).toBe("/api1/v2/invoices/inv1");
    expect(result.record).toMatchObject({ jnid: "inv1", total: 1200, due: 1000, date_status_change: 1762444800, items_count: 120 });
    expect((result.record.items as unknown[]).length).toBe(100);
    expect(result.display_text_truncated).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it("rejects a record whose ID does not match the request", async () => {
    await expect(clientWith(() => ({ jnid: "other" })).client.getFinance("materialorders", { jnid: "mo1" })).rejects.toThrow(/invalid materialorders/);
  });

  it("accepts finance bodies larger than the default response limit", async () => {
    const big = { jnid: "est1", items: Array.from({ length: 90 }, (_, i) => ({ name: `Item ${i}`, description: "x".repeat(400) })) };
    expect(JSON.stringify(big).length).toBeGreaterThan(config.maxResponseBytes);
    const result = await clientWith(() => big).client.getFinance("estimates", { jnid: "est1" });
    expect(result.record.items_count).toBe(90);
  });
});

describe("job financial summary", () => {
  it("combines sections into totals and matches payments through invoices", async () => {
    const { client, fetchMock } = clientWith((url) => {
      switch (url.pathname) {
        case "/api1/jobs/job1": return { jnid: "job1", number: "9104", name: "Doe / Roof", status_name: "Job Scheduled" };
        case "/api1/v2/estimates": return { count: 2, results: [
          { jnid: "e1", is_active: true, related: [job("job1")], status_name: "Approved", total: 12000.5, esigned: true },
          { jnid: "e2", is_active: true, related: [job("job1")], status_name: "Draft", total: 900 },
        ] };
        case "/api1/v2/invoices": return { count: 1, results: [{ jnid: "inv1", is_active: true, related: [job("job1")], total: 12000.5, total_paid: 5000, due: 7000.5 }] };
        case "/api1/budgets": return { count: 1, results: [{ jnid: "b1", is_active: true, related: [job("job1")], revenue: 12000, total_cost: 8000, total_commissions: 600, net_profit: 3400 }] };
        case "/api1/payments": return { count: 1, results: [{ jnid: "pay1", is_active: true, related: [{ id: "inv1", type: "invoice" }], total: 5000, refunded_amount: null }] };
        default: throw new Error(`unexpected ${url.pathname}`);
      }
    });
    const result = await client.getJobFinancials({ jnid: "job1" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(fetchMock.mock.calls.every((call) => call[1]?.method === "GET")).toBe(true);
    expect(result.summary).toMatchObject({ invoiced_total: 12000.5, paid_on_invoices: 5000, balance_due: 7000.5, payments_received: 5000, estimated_total: 12900.5, budget_net_profit: 3400 });
    expect(result).toMatchObject({ partial: false, failed_sections: [], incomplete: false, warnings: [], unmatched_payment_links: [], job: { number: "9104" } });
    expect(result.estimates).toMatchObject({ status: "ok", totals: { signed_count: 1, by_status: { Approved: { count: 1, total: 12000.5 }, Draft: { count: 1, total: 900 } } } });
  });

  it("keeps a failed section explicit instead of reporting zero", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api1/jobs/job1") return json({ jnid: "job1" });
      if (path === "/api1/budgets") return new Response("{}", { status: 403 });
      return json({ count: 0, results: [] });
    });
    const result = await new JobNimbusClient(config, fetchMock).getJobFinancials({ jnid: "job1" });
    expect(result).toMatchObject({ partial: true, failed_sections: ["budgets"], incomplete: true });
    expect(result.budgets).toMatchObject({ status: "error" });
    expect(result.summary.budget_net_profit).toBeNull();
    expect(result.summary.balance_due).toBe(0);
  });

  it("warns when payments point at estimates or invoices the API did not return", async () => {
    const { client } = clientWith((url) => {
      if (url.pathname === "/api1/jobs/job1") return { jnid: "job1", number: "9104" };
      if (url.pathname === "/api1/payments") return { count: 1, results: [{ jnid: "pay1", is_active: true, related: [job("job1"), { id: "aaaaaaaa-0000-4000-8000-000000000001", type: "estimate", number: "9201" }], total: 1000, invoices: [] }] };
      return { count: 0, results: [] };
    });
    const result = await client.getJobFinancials({ jnid: "job1" });
    expect(result.unmatched_payment_links).toEqual([{ payment_id: "pay1", type: "estimate", id: "aaaaaaaa-0000-4000-8000-000000000001", number: "9201" }]);
    expect(result.warnings).toHaveLength(2);
    expect(result.summary).toMatchObject({ payments_received: 1000, balance_due: null, invoiced_total: 0 });
    expect(result.incomplete).toBe(true);
  });

  it("fails when the job itself cannot be verified", async () => {
    await expect(clientWith(() => ({ jnid: "different" })).client.getJobFinancials({ jnid: "job1" })).rejects.toThrow(/invalid job/);
  });
});

describe("finance tools over MCP", () => {
  async function toolsFor(allowedTools: AppConfig["allowedTools"], profile: AppConfig["permissionProfile"]) {
    const server = createServer({ ...config, allowedTools, permissionProfile: profile }, vi.fn<typeof fetch>());
    const client = new Client({ name: "finance-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = (await client.listTools()).tools;
    const instructions = client.getInstructions();
    await client.close(); await server.close();
    return { tools, instructions };
  }

  it("registers every finance tool as read-only for ops", async () => {
    const { tools, instructions } = await toolsFor([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS], "ops");
    const finance = tools.filter((tool) => (FINANCE_READ_TOOLS as readonly string[]).includes(tool.name));
    expect(finance.map((tool) => tool.name).sort()).toEqual([...FINANCE_READ_TOOLS].sort());
    for (const tool of finance) {
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.description).toContain("Read-only");
    }
    expect(instructions).toContain("jobnimbus_get_job_financials");
  });

  it("returns a tool result and never the credential", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(json({ count: 0, results: [] }));
    const server = createServer(config, fetchMock);
    const client = new Client({ name: "finance-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: "jobnimbus_list_finance_records", arguments: { kind: "invoices", job_id: "job1" } });
    await client.close(); await server.close();
    expect(result.isError).toBeFalsy();
    const text = JSON.stringify(result);
    expect(text).toContain("\\\"returned\\\":0");
    expect(text).not.toContain(config.jobNimbusApiKey);
  });
});

describe("work order notes and labor", () => {
  const workOrder = (extra: Record<string, unknown>) => ({ jnid: "wo1", type: "workorder", number: "9001", total_line_item_price: 0, items: [], ...extra });
  const readWorkOrder = async (extra: Record<string, unknown>, fullText = false) =>
    (await clientWith(() => workOrder(extra)).client.getFinance("workorders", { jnid: "wo1", full_text: fullText }));
  const notesOf = (result: { record: Record<string, unknown> }) => result.record.notes as {
    special_instructions: { label: string; api_field: string; text: string | null; length: number };
    internal_note: { label: string; api_field: string; text: string | null; length: number };
    relation: string; note: string;
  };

  it("shows both notes, labelled apart, even when they hold the same text", async () => {
    const notes = notesOf(await readWorkOrder({ customer_note: "Check the flashing", internal_note: "Check the flashing" }));
    expect(notes.special_instructions).toEqual({ label: "Special Instructions", api_field: "customer_note", text: "Check the flashing", length: 18 });
    expect(notes.internal_note).toEqual({ label: "Internal Note", api_field: "internal_note", text: "Check the flashing", length: 18 });
    expect(notes.relation).toBe("identical");
    expect(notes.note).toContain("written twice, not two");
  });

  it("computes every relation, with CRLF and trailing spaces ignored and blank text counted as not set", async () => {
    const cases: Array<[unknown, unknown, string]> = [
      ["Line one\r\nLine two  ", "Line one\nLine two", "identical"],
      ["Full instructions here", "Full instructions", "internal_note_is_leading_part"],
      ["Short", "Short and then more", "special_instructions_is_leading_part"],
      ["Bring the ladder", "Crew paid weekly", "different"],
      ["Only this", "   ", "only_special_instructions"],
      [undefined, "Only internal", "only_internal_note"],
      ["", null, "none"],
      [" \r\n", undefined, "none"],
    ];
    for (const [customer, internal, relation] of cases) {
      const notes = notesOf(await readWorkOrder({ customer_note: customer, internal_note: internal }));
      expect(notes.relation, `${String(customer)} / ${String(internal)}`).toBe(relation);
      expect(notes.note.length).toBeGreaterThan(0);
      if (relation === "different") expect(notes.note).toContain("Two different texts");
      if (relation.endsWith("_is_leading_part")) expect(notes.note).toContain("repeats the start of the other");
    }
    const blank = notesOf(await readWorkOrder({ customer_note: "   ", internal_note: undefined }));
    expect(blank.special_instructions).toMatchObject({ text: null, length: 0 });
    expect(blank.internal_note).toMatchObject({ text: null, length: 0 });
  });

  it("previews a long note at 1,000 characters and returns it whole with full_text, with the same length and relation", async () => {
    const long = `${"a".repeat(4_990)}end-marker`;
    const extra = { customer_note: long, internal_note: long.slice(0, 1_500) };
    const preview = await readWorkOrder(extra);
    const previewNotes = notesOf(preview);
    expect(preview.display_text_truncated).toBe(true);
    expect(preview.truncated_hint).toContain("work order notes");
    expect(previewNotes.special_instructions.text).toHaveLength(1_000);
    expect(previewNotes.special_instructions.length).toBe(5_000);
    expect(previewNotes.relation).toBe("internal_note_is_leading_part");
    const full = await readWorkOrder(extra, true);
    const fullNotes = notesOf(full);
    expect(full.display_text_truncated).toBe(false);
    expect(fullNotes.special_instructions.text).toBe(long);
    expect(fullNotes.special_instructions.length).toBe(5_000);
    expect(fullNotes.internal_note.text).toHaveLength(1_500);
    expect(fullNotes.relation).toBe("internal_note_is_leading_part");
  });

  it("returns the labor pair on a payment line with top-level amounts 0, and null without labor", async () => {
    const result = await readWorkOrder({
      total_line_item_price: 1200,
      items: [
        { name: "Subcontractor Labor", item_type: "labor", price: 0, cost: 0, amount: 0, labor: { price: 1200, cost: 1200, amount: 1200 } },
        { name: "General work", item_type: "material", price: 0, cost: 0 },
        { name: "Other", labor: null },
        { name: "Array", labor: [] },
        { name: "Number", labor: 5 },
      ],
    });
    const items = result.record.items as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ price: 0, cost: 0, labor: { price: 1200, cost: 1200 } });
    expect(items[0]!.labor).toEqual({ price: 1200, cost: 1200 });
    expect(items[1]!.labor).toBeNull();
    expect(items[2]!.labor).toBeNull();
    expect(items[3]!.labor).toBeNull();
    expect(items[4]!.labor).toBeNull();
  });

  it("keeps estimates and invoices without notes or labor", async () => {
    for (const kind of ["estimates", "invoices", "materialorders"] as const) {
      const { client } = clientWith(() => ({ jnid: "r1", items: [{ name: "Line", labor: { price: 9, cost: 9 } }], internal_note: "private-note", customer_note: "customer-text" }));
      const result = await client.getFinance(kind, { jnid: "r1", full_text: true });
      expect(result.record).not.toHaveProperty("notes");
      expect((result.record.items as Array<Record<string, unknown>>)[0]).not.toHaveProperty("labor");
      expect(JSON.stringify(result)).not.toMatch(/private-note|customer-text/);
    }
  });

  it("flags notes on work order list rows without their text; other kinds get no flags", async () => {
    const { client } = clientWith(() => ({ count: 3, results: [
      { jnid: "wo1", is_active: true, customer_note: "Access code needed", internal_note: "Access code needed" },
      { jnid: "wo2", is_active: true, customer_note: "  \r\n", internal_note: "Internal only" },
      { jnid: "wo3", is_active: true },
    ] }));
    const result = await client.listFinance("workorders", {});
    expect(result.results.map((r) => [r.has_special_instructions, r.has_internal_note])).toEqual([[true, true], [false, true], [false, false]]);
    expect(JSON.stringify(result)).not.toMatch(/Access code|Internal only/);
    expect(result.results[0]).not.toHaveProperty("notes");
    for (const kind of ["estimates", "invoices"] as const) {
      const other = await clientWith(() => ({ count: 1, results: [{ jnid: "x1", is_active: true, customer_note: "text", internal_note: "text" }] })).client.listFinance(kind, {});
      expect(other.results[0]).not.toHaveProperty("has_special_instructions");
      expect(other.results[0]).not.toHaveProperty("has_internal_note");
    }
  });
});
