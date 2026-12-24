import { describe, expect, it, vi } from "vitest";
import { invoicesReport } from "../src/jobnimbus/invoices-report.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";

// Period 2026-11-02..2026-11-11 in America/New_York (EST, UTC-5): 2026-11-02T05:00Z .. 2026-11-12T05:00Z.
const at = (iso: string) => Date.parse(iso) / 1000;
const START = at("2026-11-02T05:00:00Z");
const END = at("2026-11-12T05:00:00Z");
const OCT_20 = at("2026-10-20T15:00:00Z");
const NOV_3 = at("2026-11-03T15:00:00Z");
const NOV_5 = at("2026-11-05T15:00:00Z");
const NOV_6 = at("2026-11-06T15:00:00Z");
const NOW = Date.parse("2026-11-12T15:00:00Z");

type Row = Record<string, unknown>;

const invoice = (jnid: string, fields: Row): Row => ({
  jnid, number: jnid.toUpperCase(), is_active: true, date_created: OCT_20, date_updated: NOV_6, date_invoice: OCT_20,
  date_status_change: OCT_20, date_due: 0, date_paid_in_full: 0, total: 1000, total_paid: 0, due: 1000,
  related: [{ id: `c_${jnid}`, type: "contact", name: "Test Customer" }, { id: `j_${jnid}`, type: "job", number: "1001", name: "1 Test St" }],
  ...fields,
});
const sent = (invoiceId: string, when: number, kind: "email" | "status" = "email", from = 1): Row => kind === "email"
  ? { jnid: `a_${invoiceId}_${when}_e`, record_type_name: "Invoice Sent", is_status_change: false, is_active: true, date_created: when, primary: { id: invoiceId, type: "invoice" } }
  : { jnid: `a_${invoiceId}_${when}_s`, record_type_name: "Status Changed", is_status_change: true, is_active: true, date_created: when, primary: { id: invoiceId, type: "invoice", old_status: from, new_status: 2 } };
const statusChange = (invoiceId: string, when: number, from: number, to: number): Row =>
  ({ jnid: `a_${invoiceId}_${when}_${to}`, record_type_name: "Status Changed", is_status_change: true, is_active: true, date_created: when, primary: { id: invoiceId, type: "invoice", old_status: from, new_status: to } });

const INVOICES: Row[] = [
  // still Sent, sent in the period
  invoice("still", { status_name: "Sent", date_created: NOV_3, date_status_change: NOV_3 }),
  // sent in the period, then partly paid and moved to Open: must appear
  invoice("partial", { status_name: "Open", date_status_change: NOV_6, total_paid: 400, due: 600 }),
  // sent in the period, then paid and closed
  invoice("closed", { status_name: "Closed", date_status_change: NOV_6, total_paid: 1000, due: 0, date_paid_in_full: NOV_6 }),
  // sent in the period, then voided: excluded by default
  invoice("voided", { status_name: "Void", date_status_change: NOV_6, due: 0 }),
  // draft created in the period: excluded, never reviewed
  invoice("draft", { status_name: "Draft", date_created: NOV_5, date_status_change: NOV_5 }),
  // first sent in October, re-sent in the period: not counted
  invoice("resent", { status_name: "Sent", date_status_change: OCT_20 }),
  // created in the period with a deposit, never sent through JobNimbus: approximate
  invoice("nosend", { status_name: "Open", date_created: NOV_5, date_status_change: NOV_5, total_paid: 200, due: 800 }),
  // sent in October only: not in the period
  invoice("old", { status_name: "Sent", date_status_change: OCT_20 }),
  // sent one minute before the period starts (office time)
  invoice("edge_before", { status_name: "Sent", date_status_change: START - 60 }),
  // sent in the last minute of the period (office time)
  invoice("edge_last", { status_name: "Sent", date_status_change: END - 60 }),
];

const ACTIVITIES: Row[] = [
  sent("still", NOV_3), sent("still", NOV_3, "status"),
  sent("partial", NOV_3), sent("partial", NOV_3, "status"), statusChange("partial", NOV_6, 2, 3),
  sent("closed", NOV_5), sent("closed", NOV_5, "status"), statusChange("closed", NOV_6, 2, 4),
  sent("voided", NOV_5), statusChange("voided", NOV_6, 2, 6),
  sent("resent", OCT_20), sent("resent", OCT_20, "status"), sent("resent", NOV_6),
  sent("old", OCT_20, "status"),
  sent("edge_before", START - 60, "status"),
  sent("edge_last", END - 60, "status"),
  // unrelated activities the provider may return when it ignores filters
  { jnid: "a_job", record_type_name: "Status Changed", is_status_change: true, is_active: true, date_created: NOV_5, primary: { id: "somejob", type: "job", new_status: 2 } },
  { jnid: "a_note", record_type_name: "Note", is_active: true, date_created: NOV_5, primary: { id: "still", type: "invoice" } },
];

type Must = Record<string, Record<string, unknown>>[];
const rangeOf = (must: Must, field: string) => must.find((m) => m.range && field in m.range)?.range?.[field] as { gte?: number; lt?: number } | undefined;
const inRange = (value: unknown, range: { gte?: number; lt?: number } | undefined) =>
  !range || (typeof value === "number" && (range.gte === undefined || value >= range.gte) && (range.lt === undefined || value < range.lt));

interface ProviderOptions { ignoreFilters?: boolean; failActivities?: boolean; endlessActivities?: boolean; invoices?: Row[]; activities?: Row[] }

/** Mock JobNimbus that applies the filters the report sends (or ignores them). */
function provider(options: ProviderOptions = {}) {
  const invoices = options.invoices ?? INVOICES;
  const activities = options.activities ?? ACTIVITIES;
  return vi.fn(async (path: string) => {
    const url = new URL(`https://x/${path}`);
    const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
    const from = Number(url.searchParams.get("from") ?? 0);
    const size = Number(url.searchParams.get("size") ?? 10);
    if (url.pathname === "/activities") {
      if (options.failActivities) throw new Error("down");
      if (options.endlessActivities) {
        return { count: 50_000, activity: Array.from({ length: size }, (_, i) => ({ jnid: `n${from + i}`, record_type_name: "Note", date_created: NOV_5, primary: { id: "x", type: "job" } })) };
      }
      let rows = activities;
      if (!options.ignoreFilters) {
        const ids = must.find((m) => m.terms && "primary.id" in m.terms)?.terms?.["primary.id"] as string[] | undefined;
        const types = must.find((m) => m.terms && "record_type_name" in m.terms)?.terms?.record_type_name as string[] | undefined;
        const range = rangeOf(must, "date_created");
        rows = rows.filter((a) => (!ids || ids.includes((a.primary as Row).id as string)) && (!types || types.includes(a.record_type_name as string)) &&
          (!must.some((m) => m.term && "primary.type" in m.term) || (a.primary as Row).type === "invoice") && inRange(a.date_created, range));
      }
      return { count: rows.length, activity: rows.slice(from, from + size) };
    }
    if (url.pathname === "/v2/invoices") {
      let rows = invoices;
      if (!options.ignoreFilters) {
        const ids = must.find((m) => m.terms && "jnid" in m.terms)?.terms?.jnid as string[] | undefined;
        const statuses = must.find((m) => m.terms && "status_name" in m.terms)?.terms?.status_name as string[] | undefined;
        rows = rows.filter((r) => (!ids || ids.includes(r.jnid as string)) && (!statuses || statuses.includes(r.status_name as string)) &&
          ["date_created", "date_status_change", "date_invoice"].every((field) => inRange(r[field], rangeOf(must, field))));
      }
      return { count: rows.length, results: rows.slice(from, from + size) };
    }
    throw new Error(`unexpected ${path}`);
  });
}

const PERIOD = { from_date: "2026-11-02", to_date: "2026-11-11" };

describe("invoices report", () => {
  it("lists invoices first sent in the period whatever their status now", async () => {
    const read = provider();
    const result = await invoicesReport(PERIOD, read, () => NOW);
    const byId = Object.fromEntries(result.results.map((r) => [r.jnid, r]));
    expect(Object.keys(byId).sort()).toEqual(["closed", "edge_last", "nosend", "partial", "still"]);

    expect(byId.still).toMatchObject({ status: "Sent", sent_date: "2026-11-03", sent_date_source: "invoice_sent_activity", sent_date_confidence: "exact", times_sent: 1, balance_due: 1000, age_days: 9 });
    expect(byId.partial).toMatchObject({ status: "Open", sent_date: "2026-11-03", sent_date_confidence: "exact", total_paid: 400, balance_due: 600 });
    expect(byId.closed).toMatchObject({ status: "Closed", balance_due: 0, paid_in_full_date: "2026-11-06" });
    expect(byId.still?.customer).toEqual({ id: "c_still", name: "Test Customer" });
    expect(byId.still?.job).toEqual({ id: "j_still", number: "1001", name: "1 Test St" });

    // Created in the period with no send record: approximate and reviewed.
    expect(byId.nosend).toMatchObject({ sent_date: "2026-11-05", sent_date_source: "created_date", sent_date_confidence: "approximate" });
    expect(result.needs_review.map((r) => r.jnid)).toEqual(["nosend"]);

    expect(result.resent_in_period).toEqual([{ jnid: "resent", number: "RESENT", status: "Sent", first_sent_date: "2026-10-20", last_sent_in_period: "2026-11-06" }]);
    expect(result.excluded_by_status).toEqual({ Void: 1 });
    expect(result.totals).toEqual({ count: 5, sum_total: 5000, sum_paid: 1600, sum_balance_due: 3400 });
    expect(result.by_confidence?.approximate.count).toBe(1);
    expect(result.by_confidence?.exact.count).toBe(4);
    expect(result.by_status.Open).toEqual({ count: 2, sum_total: 2000, sum_paid: 600, sum_balance_due: 1400 });
    expect(result.complete).toBe(true);
    expect(result.send_history).toBe("ok");
    // Sorted by sent date.
    expect(result.results.map((r) => r.jnid)).toEqual(["partial", "still", "closed", "nosend", "edge_last"]);
  });

  it("uses office-time window edges", async () => {
    const result = await invoicesReport(PERIOD, provider(), () => NOW);
    const ids = result.results.map((r) => r.jnid);
    expect(ids).toContain("edge_last");
    expect(ids).not.toContain("edge_before");
    const sentRange = (await (async () => {
      const read = provider();
      await invoicesReport(PERIOD, read, () => NOW);
      const first = read.mock.calls.map(([p]) => p as string).find((p) => p.startsWith("activities?"))!;
      return JSON.parse(new URL(`https://x/${first}`).searchParams.get("filter")!).must[2].range.date_created;
    })());
    expect(sentRange).toEqual({ gte: START, lt: END });
  });

  it("gives the same answer when the provider ignores every filter", async () => {
    const filtered = await invoicesReport(PERIOD, provider(), () => NOW);
    const ignored = await invoicesReport(PERIOD, provider({ ignoreFilters: true }), () => NOW);
    expect(ignored.results.map((r) => r.jnid).sort()).toEqual(filtered.results.map((r) => r.jnid).sort());
    expect(ignored.totals).toEqual(filtered.totals);
    // A lookup by ID that returns other invoices is not trusted: the re-sent one is reported unreadable, not guessed.
    expect(ignored.resent_in_period).toEqual([]);
    expect(ignored.complete).toBe(false);
    expect(ignored.warnings.join(" ")).toMatch(/1 invoice\(s\) with a send record in the period could not be read/);
  });

  it("includes Draft and Void only when asked", async () => {
    const result = await invoicesReport({ ...PERIOD, statuses: ["void", "Open"] }, provider(), () => NOW);
    expect(result.results.map((r) => r.jnid).sort()).toEqual(["nosend", "partial", "voided"]);
    expect(result.results.find((r) => r.jnid === "voided")?.status).toBe("Void");
  });

  it("rejects unknown statuses and bad periods before reading", async () => {
    const read = provider();
    await expect(invoicesReport({ ...PERIOD, statuses: ["Snet"] }, read)).rejects.toThrow(/Unknown invoice status: Snet\. Valid statuses: Draft, Sent, Open, Closed, Cancelled, Void/);
    await expect(invoicesReport({ from_date: "2026-11-11", to_date: "2026-11-02" }, read)).rejects.toThrow(/on or after/);
    await expect(invoicesReport({ from_date: "2025-01-01", to_date: "2026-11-02" }, read)).rejects.toThrow(/at most one year/);
    await expect(invoicesReport({ from_date: "2026-11-02" } as never, read)).rejects.toThrow(/to_date/);
    expect(read).not.toHaveBeenCalled();
  });

  it("filters to invoices with a balance and returns totals only with limit 0", async () => {
    const result = await invoicesReport({ ...PERIOD, only_with_balance: true, limit: 0 }, provider(), () => NOW);
    expect(result.results).toEqual([]);
    expect(result.totals).toEqual({ count: 4, sum_total: 4000, sum_paid: 600, sum_balance_due: 3400 });
    expect(result.next_from).toBeNull();
  });

  it("pages the sorted list", async () => {
    const first = await invoicesReport({ ...PERIOD, limit: 2 }, provider(), () => NOW);
    expect(first.results.map((r) => r.jnid)).toEqual(["partial", "still"]);
    expect(first.next_from).toBe(2);
    const second = await invoicesReport({ ...PERIOD, limit: 2, from: 4 }, provider(), () => NOW);
    expect(second.results.map((r) => r.jnid)).toEqual(["edge_last"]);
    expect(second.next_from).toBeNull();
  });

  it("marks the report incomplete when the send history is longer than the scan", async () => {
    const result = await invoicesReport(PERIOD, provider({ endlessActivities: true }), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.send_history).toBe("partial");
    expect(result.warnings.join(" ")).toMatch(/only part was read/);
  });

  const sendRow = (jnid: string) => sent("still", NOV_3);
  function cutActivities(kind: "short" | "empty" | "later" | "last" | "empty_last", earlier = false) {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      const isEarlier = must.some((m) => m.range && "date_created" in m.range && (m.range.date_created as { lt?: number }).lt === START);
      if (earlier !== isEarlier) return base(path);
      const from = Number(url.searchParams.get("from") ?? 0);
      const size = Number(url.searchParams.get("size") ?? 100);
      const row = (id: string) => ({ ...sendRow(id), jnid: id });
      if (kind === "short") return { count: 5, activity: [row("a1")] };
      if (kind === "empty") return { count: 5, activity: [] };
      if (kind === "later") {
        if (from === 0) return { count: size + 5, activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 5, activity: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, activity: [row("last")] };
      }
      if (from === 0) return { activity: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, activity: [] };
    });
  }

  function cutInvoices(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    const base = provider();
    return vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/v2/invoices") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      if (must.some((m) => m.terms && "jnid" in m.terms)) return base(path);
      const from = Number(url.searchParams.get("from") ?? 0);
      const size = Number(url.searchParams.get("size") ?? 100);
      const row = (id: string) => invoice(id, { status_name: "Sent", date_created: NOV_3, date_status_change: NOV_3 });
      if (kind === "short") return { count: 5, results: [row("i1")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: size + 5, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 5, results: [row("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
        return { count: size + 1, results: [row("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => row(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s send-history page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await invoicesReport(PERIOD, cutActivities(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.send_history).toBe("partial");
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("invoice send records"));
  });

  it.each(["short", "empty", "later"] as const)("a %s invoice scan page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await invoicesReport(PERIOD, cutInvoices(kind), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("invoices"));
  });

  it.each(["short", "empty", "later"] as const)("a %s earlier-send page with a higher count marks first sends unchecked", async (kind) => {
    const base = cutActivities(kind, true);
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      const isEarlier = must.some((m) => m.range && "date_created" in m.range && (m.range.date_created as { lt?: number }).lt === START);
      if (!isEarlier) return base(path);
      const page = await base(path) as { count: number; activity: Row[] };
      if (kind === "empty") return { count: page.count, activity: [] };
      const notes = page.activity.map((_, i) => ({ jnid: `n${i}`, record_type_name: "Note", is_active: true, date_created: OCT_20, primary: { id: "still", type: "invoice" } }));
      return { count: page.count, activity: [sent("resent", OCT_20), ...notes.slice(1)] };
    });
    const result = await invoicesReport(PERIOD, read, () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.needs_review.find((r) => r.jnid === "still")?.reason).toBe("Earlier send records could not be checked; it may have been first sent before the period.");
    if (kind === "empty") {
      expect(result.needs_review.find((r) => r.jnid === "resent")?.reason).toBe("Earlier send records could not be checked; it may have been first sent before the period.");
    } else {
      expect(result.needs_review.some((r) => r.jnid === "resent")).toBe(false);
      expect(result.resent_in_period?.some((r) => r.jnid === "resent")).toBe(true);
    }
  });

  it("an earlier-send page limit names the 1,000 record scan and marks unchecked invoices", async () => {
    const base = provider();
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      const isEarlier = must.some((m) => m.range && "date_created" in m.range && (m.range.date_created as { lt?: number }).lt === START);
      if (!isEarlier) return base(path);
      const from = Number(url.searchParams.get("from") ?? 0);
      const size = Number(url.searchParams.get("size") ?? 100);
      return { count: 50_000, activity: Array.from({ length: size }, (_, i) => ({ jnid: `e${from + i}`, record_type_name: "Note", date_created: OCT_20, primary: { id: "still", type: "invoice" } })) };
    });
    const result = await invoicesReport(PERIOD, read, () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toContain("More than 1000 earlier send records");
    expect(result.warnings.filter((w) => w.includes("More than 1000 earlier send records")).length).toBe(1);
    expect(result.needs_review.find((r) => r.jnid === "still")?.reason).toBe("Earlier send records could not be checked; it may have been first sent before the period.");
  });

  const earlierCutWarning = "Earlier send records were not read in full. Invoices may be counted as first sent in the period although they were sent before, so the count may be too high. Repeat the same call.";
  const earlierLimitWarning = "More than 1000 earlier send records for some invoices; only part was read. Invoices may be counted as first sent in the period although they were sent before, so the count may be too high. Use a shorter range.";
  const earlierFailedWarning = "Earlier send records could not be read for some invoices; they are counted as first sent in the period and listed in needs_review.";

  it("an unchecked earlier send is approximate, stays counted, and is listed in needs_review", async () => {
    const cut = await invoicesReport(PERIOD, cutActivities("short", true), () => NOW);
    expect(cut.results.find((r) => r.jnid === "still")).toMatchObject({ sent_date_confidence: "approximate" });
    expect(cut.by_confidence?.exact.count).toBe(0);
    expect(cut.by_confidence?.approximate.count).toBe(6);
    expect(cut.totals.count).toBe(6);
    expect(cut.needs_review.find((r) => r.jnid === "still")?.reason).toBe("Earlier send records could not be checked; it may have been first sent before the period.");
    expect(cut.warnings).toContain(earlierCutWarning);
    expect(cut.warnings.join(" ")).not.toMatch(/lower bound/);
    expect(cut.warnings.filter((w) => w.includes("may be too high")).length).toBe(1);

    const base = provider();
    const failed = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      const isEarlier = must.some((m) => m.range && "date_created" in m.range && (m.range.date_created as { lt?: number }).lt === START);
      if (isEarlier) throw new Error("earlier down");
      return base(path);
    });
    const unread = await invoicesReport(PERIOD, failed, () => NOW);
    expect(unread.results.find((r) => r.jnid === "still")).toMatchObject({ sent_date_confidence: "approximate" });
    expect(unread.by_confidence?.exact.count).toBe(0);
    expect(unread.by_confidence?.approximate.count).toBe(6);
    expect(unread.totals.count).toBe(6);
    expect(unread.needs_review.find((r) => r.jnid === "still")?.reason).toBe("Earlier send records could not be checked; it may have been first sent before the period.");
    expect(unread.warnings).toContain(earlierFailedWarning);
  });

  it("an earlier-send page limit says the count may be too high and to use a shorter range", async () => {
    const base = provider();
    const read = vi.fn(async (path: string) => {
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/activities") return base(path);
      const must = ((JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: Must }).must) ?? [];
      const isEarlier = must.some((m) => m.range && "date_created" in m.range && (m.range.date_created as { lt?: number }).lt === START);
      if (!isEarlier) return base(path);
      const from = Number(url.searchParams.get("from") ?? 0);
      const size = Number(url.searchParams.get("size") ?? 100);
      return { count: 50_000, activity: Array.from({ length: size }, (_, i) => ({ jnid: `e${from + i}`, record_type_name: "Note", date_created: OCT_20, primary: { id: "still", type: "invoice" } })) };
    });
    const result = await invoicesReport(PERIOD, read, () => NOW);
    expect(result.warnings).toContain(earlierLimitWarning);
    expect(result.warnings.join(" ")).toContain("More than 1000 earlier send records");
    expect(result.warnings.join(" ")).not.toMatch(/lower bound/);
    expect(result.warnings.filter((w) => w.includes("may be too high")).length).toBe(1);
    expect(result.results.find((r) => r.jnid === "still")).toMatchObject({ sent_date_confidence: "approximate" });
    expect(result.by_confidence?.exact.count).toBe(0);
    expect(result.totals.count).toBe(6);
  });

  it.each(["last", "empty_last"] as const)("a valid %s send-history page stays complete", async (kind) => {
    const result = await invoicesReport(PERIOD, cutActivities(kind), () => NOW);
    expect(result.send_history).toBe("ok");
    expect(result.complete).toBe(true);
  });

  it.each(["last", "empty_last"] as const)("a valid %s invoice scan page stays complete", async (kind) => {
    const result = await invoicesReport(PERIOD, cutInvoices(kind), () => NOW);
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/fewer/);
  });

  it.each(["last", "empty_last"] as const)("a valid %s earlier-send page stays complete", async (kind) => {
    const result = await invoicesReport(PERIOD, cutActivities(kind, true), () => NOW);
    expect(result.send_history).toBe("ok");
    expect(result.complete).toBe(true);
  });

  it("falls back to the Sent status date when the history cannot be read, and says so", async () => {
    const result = await invoicesReport(PERIOD, provider({ failActivities: true }), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.send_history).toBe("error");
    const still = result.results.find((r) => r.jnid === "still");
    expect(still).toMatchObject({ sent_date_source: "status_date", sent_date_confidence: "exact" });
    // The invoice that moved to Open after being sent cannot be found without history: warned, not silently zero.
    expect(result.results.some((r) => r.jnid === "partial")).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/may be missing/);
    expect(result.needs_review.find((r) => r.jnid === "nosend")?.reason).toMatch(/could not be read/);
  });

  it("warns when invoices behind send records cannot be read", async () => {
    const result = await invoicesReport(PERIOD, provider({ invoices: INVOICES.filter((r) => r.jnid !== "partial") }), () => NOW);
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/1 invoice\(s\) with a send record in the period could not be read/);
  });

  it("reports by created date and by invoice date", async () => {
    const created = await invoicesReport({ ...PERIOD, date_basis: "created" }, provider(), () => NOW);
    expect(created.results.map((r) => r.jnid).sort()).toEqual(["nosend", "still"]);
    expect(created.results.find((r) => r.jnid === "still")).toMatchObject({ sent_date: "2026-11-03", sent_date_source: "status_date" });
    expect(created.results.find((r) => r.jnid === "nosend")).toMatchObject({ sent_date: null, sent_date_source: null });
    expect(created.excluded_by_status).toEqual({ Draft: 1 });
    expect("resent_in_period" in created).toBe(false);

    const dated = await invoicesReport({ ...PERIOD, date_basis: "invoice_date" }, provider({ invoices: [invoice("d1", { status_name: "Open", date_invoice: NOV_5 })] }), () => NOW);
    expect(dated.results.map((r) => r.jnid)).toEqual(["d1"]);
    expect(dated.results[0]).toMatchObject({ invoice_date: "2026-11-05" });
  });

  it("returns an error, not an empty report, when invoices cannot be read", async () => {
    const read = vi.fn(async () => { throw new Error("down"); });
    await expect(invoicesReport({ ...PERIOD, date_basis: "created" }, read)).rejects.toThrow(/could not be read/);
  });
});

describe("invoices report errors", () => {
  it("errors in sent mode when nothing can be read", async () => {
    const read = vi.fn(async () => { throw new Error("down"); });
    await expect(invoicesReport(PERIOD, read)).rejects.toThrow(/could not be read/);
  });
});
