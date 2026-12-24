import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { findContacts, findContactsSchema } from "../src/jobnimbus/find-contacts.js";
import { cutPageWarning } from "../src/jobnimbus/paging.js";

const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 16) / 1000;
const SETTINGS = {
  workflows: [
    { id: 1, object_type: "contact", name: "Customer", status: [{ id: 1, name: "Active", order: 1 }, { id: 2, name: "Inactive", order: 2 }] },
    { id: 2, object_type: "contact", name: "Vendor", status: [{ id: 3, name: "Active", order: 1 }] },
    { id: 10, object_type: "job", name: "Retail", status: [{ id: 9, name: "Lead", order: 1 }] },
  ],
  sources: [
    { JobSourceId: 1, SourceName: "Website", IsActive: true },
    { JobSourceId: 2, SourceName: "Yard Sign", IsActive: true },
    { JobSourceId: 3, SourceName: "Old Mailer", IsActive: false },
  ],
};

// Invented users: sales reps are resolved to their IDs before the contact read.
const USERS = { users: [
  { id: "u1", first_name: "Jordan", last_name: "Rivera", is_active: true },
  { id: "u2", first_name: "Riley", last_name: "Chen", is_active: true },
  { id: "u3", first_name: "Riley", last_name: "Chenburg", is_active: false },
  { id: "u4", first_name: "Rae", last_name: "Nobody", is_active: true },
] };

type Contact = Record<string, unknown> & { jnid: string; display_name: string; status_name: string; date_created: number };
const contact = (jnid: string, name: string, fields: Partial<Contact> = {}): Contact => ({
  jnid, number: jnid.toUpperCase(), is_active: true, display_name: name, record_type_name: "Customer", status_name: "Active",
  date_created: at(2026, 10, 5), sales_rep: "u1", sales_rep_name: "Jordan Rivera", mobile_phone: "5555550100", email: `${jnid}@example.com`,
  address_line1: "1 Main St", city: "Maple Hollow", state_text: "OH", zip: "00110", ...fields,
});
const CONTACTS = [
  contact("c1", "Betty Ann Lambert"),
  contact("c2", "John Lambert", { status_name: "Inactive", date_created: at(2026, 9, 1), city: "Cedar Ridge", zip: "00128" }),
  contact("c3", "Example Supply Co.", { record_type_name: "Vendor", sales_rep_name: "Riley Chen", sales_rep: "u2" }),
  contact("c4", "Peter Smith", { date_created: at(2026, 10, 20) }),
];

type Must = Record<string, Record<string, unknown>>[];
function provider(rows = CONTACTS) {
  return vi.fn(async (path: string) => {
    if (path === "account/settings") return SETTINGS;
    if (path === "account/users") return USERS;
    const url = new URL(`https://x/${path}`);
    if (url.pathname !== "/contacts") throw new Error(`unexpected ${path}`);
    const must = (JSON.parse(url.searchParams.get("filter")!) as { must: Must }).must;
    const phrase = must.find((m) => m.match_phrase)?.match_phrase?.display_name as string | undefined;
    const names = must.find((m) => m.terms)?.terms?.status_name as string[] | undefined;
    const range = must.find((m) => m.range)?.range?.date_created as { gte?: number; lte?: number } | undefined;
    const matched = rows.filter((r) => (!phrase || r.display_name.toLowerCase().includes(phrase.toLowerCase())) &&
      (!names || names.includes(r.status_name)) &&
      (!range || ((range.gte === undefined || r.date_created >= range.gte) && (range.lte === undefined || r.date_created <= range.lte))));
    return { count: matched.length, results: matched };
  });
}

describe("find contacts", () => {
  it("finds contacts by name, newest first, with phone and email", async () => {
    const result = await findContacts({ query: "lambert" }, 100, provider());
    expect(result.total_contacts).toBe(2);
    expect(result.contacts.map((c) => c.jnid)).toEqual(["c1", "c2"]);
    expect(result.contacts[0]).toMatchObject({ name: "Betty Ann Lambert", phone: "5555550100", email: "c1@example.com", created_date: "2026-10-05" });
    expect(result.by_status).toEqual([{ name: "Active", count: 1 }, { name: "Inactive", count: 1 }]);
  });

  it("filters by contact workflow, status, dates, sales rep, city and zip", async () => {
    const read = provider();
    const customers = await findContacts({ workflow: "customer", statuses: ["active"], created_from: "2026-10-01", created_to: "2026-10-31" }, 100, read);
    expect(customers.contacts.map((c) => c.jnid)).toEqual(["c4", "c1"]);
    expect(customers.filters.statuses).toEqual(["Active"]);
    const must = JSON.parse(new URL(`https://x/${read.mock.calls[1]![0]}`).searchParams.get("filter")!).must;
    expect(must).toContainEqual({ terms: { status_name: ["Active"] } });
    expect((await findContacts({ sales_rep: "riley" }, 100, provider())).contacts.map((c) => c.jnid)).toEqual(["c3"]);
    expect((await findContacts({ city: "cedar ridge" }, 100, provider())).contacts.map((c) => c.jnid)).toEqual(["c2"]);
    const byZip = await findContacts({ zip: "00110", limit: 0 }, 100, provider());
    expect(byZip.total_contacts).toBe(3);
    expect(byZip.warnings).toEqual([]);
    expect((await findContacts({ sales_rep: "jordan" }, 100, provider())).warnings).toEqual([]);
  });

  it("rejects missing filters and unknown names", async () => {
    await expect(findContacts({}, 100, provider())).rejects.toThrow(/at least one filter/);
    await expect(findContacts({ workflow: "Retail" }, 100, provider())).rejects.toThrow(/Contact workflows: Customer, Vendor/);
    await expect(findContacts({ statuses: ["Lead"] }, 100, provider())).rejects.toThrow(/Contact statuses: Active, Inactive/);
  });
});

// Invented contacts with lead sources.
const SOURCED = [
  contact("s1", "Ann Web", { source: 1, source_name: "Website", date_created: at(2026, 10, 3) }),
  contact("s2", "Bob Sign", { source: 2, source_name: "Yard Sign", date_created: at(2026, 10, 4) }),
  contact("s3", "Cy Nobody", { source: null, source_name: null, date_created: at(2026, 10, 6) }),
  contact("s4", "Di Mailer", { source: 3, source_name: "Old Mailer", date_created: at(2026, 10, 7) }),
  contact("s5", "Ed Web", { source: 1, source_name: "Website", date_created: at(2026, 9, 1) }),
];
const pathsOf = (read: ReturnType<typeof provider>) => read.mock.calls.map((c) => String(c[0]).split("?")[0]);

describe("find contacts by lead source", () => {
  it("filters by lead source names (loose, inactive accepted) within the dates, with counts and the source on each row", async () => {
    const read = provider(SOURCED);
    const result = await findContacts({ created_from: "2026-10-01", lead_source: ["website", "OLD MAILER"] }, 100, read);
    expect(result.filters.lead_source).toEqual(["Website", "Old Mailer"]);
    expect(result.contacts.map((c) => c.jnid)).toEqual(["s4", "s1"]);
    expect(result.contacts[1]!.lead_source).toEqual({ id: 1, name: "Website", from: "contact" });
    expect(result.by_lead_source).toEqual([{ name: "Old Mailer", count: 1 }, { name: "Website", count: 1 }]);
    expect(result.total_contacts).toBe(2);
    // Settings once, then the contact scan with the provider's date filter.
    expect(pathsOf(read)).toEqual(["account/settings", "contacts"]);
    const scan = new URL(`https://x/${read.mock.calls[1]![0]}`);
    expect(scan.searchParams.get("fields")).toContain("source,source_name");
  });

  it("selects contacts with no source with (none), and counts every source without a filter", async () => {
    const none = await findContacts({ created_from: "2026-10-01", lead_source: ["(none)"] }, 100, provider(SOURCED));
    expect(none.contacts.map((c) => c.jnid)).toEqual(["s3"]);
    expect(none.contacts[0]!.lead_source).toEqual({ id: null, name: null, from: "none" });
    expect(none.filters.lead_source).toEqual(["(none)"]);
    const all = await findContacts({ created_from: "2026-09-01" }, 100, provider(SOURCED));
    expect(all.by_lead_source).toEqual([{ name: "Website", count: 2 }, { name: "(none)", count: 1 }, { name: "Old Mailer", count: 1 }, { name: "Yard Sign", count: 1 }]);
  });

  it("rejects an unknown lead source before reading any contact, listing the active names", async () => {
    const read = provider(SOURCED);
    await expect(findContacts({ created_from: "2026-10-01", lead_source: ["Webiste"] }, 100, read))
      .rejects.toThrow(/Lead source "Webiste" is not a lead source.*Lead sources: Website, Yard Sign\./);
    expect(pathsOf(read)).toEqual(["account/settings"]);
  });

  it("rejects lead_source as the only filter (it would scan every contact) and accepts it with a date or another filter", async () => {
    const read = provider(SOURCED);
    await expect(findContacts({ lead_source: ["Website"] }, 100, read)).rejects.toThrow(/Give at least one filter.*add created_from\/created_to/);
    expect(read).not.toHaveBeenCalled();
    expect((await findContacts({ created_to: "2026-12-31", lead_source: ["Website"] }, 100, provider(SOURCED))).total_contacts).toBe(2);
    expect((await findContacts({ query: "web", lead_source: ["Website"] }, 100, provider(SOURCED))).total_contacts).toBe(2);
    // Without lead_source the message names only the other filters.
    await expect(findContacts({}, 100, provider())).rejects.toThrow(/query: Give at least one filter\.$/);
  });

  it("leaves the other keys and values alone when lead_source is not given, and reads no settings for it", async () => {
    const read = provider();
    const result = await findContacts({ query: "lambert" }, 100, read);
    expect(pathsOf(read)).toEqual(["contacts"]);
    const { by_lead_source: byLeadSource, ...rest } = result;
    expect(byLeadSource).toEqual([{ name: "(none)", count: 2 }]);
    expect(Object.keys(rest)).toEqual(["filters", "how_counted", "total_contacts", "by_status", "by_workflow", "by_sales_rep", "complete", "returned", "from", "next_from", "contacts", "warnings"]);
    expect(rest.filters).toEqual({ query: "lambert", number: null, workflow: "all", statuses: "all", created_from: null, created_to: null, sales_rep: null, address: null, city: null, zip: null, lead_source: null });
    expect(rest).toMatchObject({ total_contacts: 2, complete: true, returned: 2, from: 0, next_from: null, warnings: [] });
    expect(rest.by_status).toEqual([{ name: "Active", count: 1 }, { name: "Inactive", count: 1 }]);
    const { lead_source: rowSource, ...row } = rest.contacts[0]!;
    expect(rowSource).toEqual({ id: null, name: null, from: "none" });
    expect(row).toEqual({
      jnid: "c1", number: "C1", name: "Betty Ann Lambert", company: null, workflow: "Customer", status: "Active", sales_rep: "Jordan Rivera",
      created_date: "2026-10-05", phone: "5555550100", email: "c1@example.com", address: "1 Main St, Maple Hollow, OH, 00110",
    });
  });
});

// Invented contacts and streets. This provider applies the address, city and ZIP
// filters the way JobNimbus does: whole-value phrase, wildcard on the whole value, case ignored.
const HOMES = [
  contact("h1", "Ana Heron", { address_line1: "27 Stone Wren Rd", city: "Egretville", zip: "00199" }),
  contact("h2", "Bo Heron", { address_line1: "127 Stone Wren Road", city: "Egretville", zip: "00199-1234", date_created: at(2026, 10, 6) }),
  contact("h3", "Cy Plover", { address_line1: "8 O'Rwell Pt", city: "St. Ibis", zip: "00198", date_created: at(2026, 10, 7) }),
  contact("h4", "Di Plover", { address_line1: "N Tern St", city: "Egretville", zip: "00198", status_name: "Inactive", date_created: at(2026, 9, 1) }),
  contact("h5", "Ed Nowhere", { address_line1: null, city: null, zip: null }),
];
type Clause = Record<string, Record<string, unknown>>;
function strictProvider(rows: Contact[] = HOMES) {
  const value = (row: Contact, field: string) => (typeof row[field] === "string" ? (row[field] as string).toLowerCase() : null);
  const passes = (row: Contact, clause: Clause): boolean => {
    const [kind, body] = Object.entries(clause)[0]!;
    const [field, wanted] = Object.entries(body)[0]!;
    if (kind === "term") return row[field] === wanted;
    if (kind === "terms") return (wanted as unknown[]).includes(row[field]);
    if (kind === "match_phrase") return value(row, field) === (wanted as string).toLowerCase();
    if (kind === "prefix") return value(row, field)?.startsWith(wanted as string) ?? false;
    if (kind === "wildcard") return value(row, field) !== null && new RegExp(`^${(wanted as string).replace(/\*/g, ".*")}$`).test(value(row, field)!);
    if (kind === "range") { const r = wanted as { gte?: number; lte?: number }; const v = row[field] as number; return (r.gte === undefined || v >= r.gte) && (r.lte === undefined || v <= r.lte); }
    throw new Error(`unexpected clause ${kind}`);
  };
  return vi.fn(async (path: string) => {
    if (path === "account/settings") return SETTINGS;
    if (path === "account/users") return USERS;
    const url = new URL(`https://x/${path}`);
    const { must, should } = JSON.parse(url.searchParams.get("filter")!) as { must: Clause[]; should?: Clause[] };
    const matched = rows.filter((row) => must.every((c) => passes(row, c)) && (!should || should.some((c) => passes(row, c))));
    const from = Number(url.searchParams.get("from")); const size = Number(url.searchParams.get("size"));
    return { count: matched.length, results: matched.slice(from, from + size) };
  });
}
const filterOf = (read: { mock: { calls: string[][] } }, index = 0) => JSON.parse(new URL(`https://x/${read.mock.calls[index]![0]}`).searchParams.get("filter")!);
const ids = (result: { contacts: { jnid: string }[] }) => result.contacts.map((c) => c.jnid);
const ACTIVE = { term: { is_active: true } };

describe("find contacts by street address", () => {
  it("accepts an address as the only filter and sends one clause per word, without street types or directions", async () => {
    const read = strictProvider();
    const result = await findContacts({ address: "27 Stone Wren Road" }, 100, read);
    expect(ids(result)).toEqual(["h1"]);
    expect(result).toMatchObject({ total_contacts: 1, complete: true, warnings: [], filters: { address: "27 Stone Wren Road" } });
    expect(read).toHaveBeenCalledOnce();
    expect(filterOf(read)).toEqual({ must: [ACTIVE,
      { wildcard: { address_line1: "*27*" } }, { wildcard: { address_line1: "*stone*" } }, { wildcard: { address_line1: "*wren*" } }] });
  });

  it("finds Rd with Road and Road with Rd, in any case", async () => {
    expect(ids(await findContacts({ address: "STONE WREN ROAD" }, 100, strictProvider()))).toEqual(["h2", "h1"]);
    expect(ids(await findContacts({ address: "stone wren rd" }, 100, strictProvider()))).toEqual(["h2", "h1"]);
    expect(ids(await findContacts({ address: "Tern Street North" }, 100, strictProvider()))).toEqual(["h4"]);
    expect(ids(await findContacts({ address: "Stone Wren Court" }, 100, strictProvider()))).toEqual([]);
  });

  it("filters out locally what a looser provider answer brings: 27 is not 127", async () => {
    const everything = vi.fn(async () => ({ count: HOMES.length, results: HOMES }));
    expect(ids(await findContacts({ address: "27 Stone Wren" }, 100, everything))).toEqual(["h1"]);
    expect(ids(await findContacts({ address: "127 Stone" }, 100, everything))).toEqual(["h2"]);
  });

  it("combines with a name, statuses and dates", async () => {
    const read = strictProvider();
    const byName = await findContacts({ address: "stone wren", query: "Ana Heron" }, 100, read);
    expect(ids(byName)).toEqual(["h1"]);
    expect(filterOf(read).must).toHaveLength(3);
    expect(filterOf(read).should).toContainEqual({ match_phrase: { display_name: "Ana Heron" } });
    expect(ids(await findContacts({ address: "tern", statuses: ["inactive"] }, 100, strictProvider()))).toEqual(["h4"]);
    expect(ids(await findContacts({ address: "tern", statuses: ["active"] }, 100, strictProvider()))).toEqual([]);
    expect(ids(await findContacts({ address: "stone", created_from: "2026-10-06" }, 100, strictProvider()))).toEqual(["h2"]);
  });

  it("never sends the caller's wildcards or quotes as operators", async () => {
    const read = strictProvider();
    await findContacts({ address: "*2?7* \"stone\" q*z {\"term\":1}" }, 100, read);
    const sent = filterOf(read).must.slice(1).map((c: Clause) => c.wildcard!.address_line1);
    expect(sent).toEqual(["*2*", "*7*", "*stone*", "*q*", "*z*", "*term*", "*1*"]);
  });

  it("finds an address whose apostrophe or accent is typed as stored, with or without it in the record", async () => {
    const read = strictProvider([...HOMES, contact("h6", "Fe Orwell", { address_line1: "9 Orwell Pt", date_created: at(2026, 10, 8) })]);
    expect(ids(await findContacts({ address: "o\u2019rwell point" }, 100, read))).toEqual(["h6", "h3"]);
    expect(filterOf(read).must[1]).toEqual({ wildcard: { address_line1: "*o*rwell*" } });
    const accent = strictProvider([contact("h7", "Gi", { address_line1: "3 Caf\u00e9 Ln" }), contact("h8", "Hu", { address_line1: "4 Cafe Ln", date_created: at(2026, 10, 1) })]);
    expect(ids(await findContacts({ address: "caf\u00e9 lane" }, 100, accent))).toEqual(["h7", "h8"]);
  });

  it("finds an address with a character that decomposes, typed as stored", async () => {
    const read = strictProvider([contact("h9", "Io", { address_line1: "27\u00bd Stone Rd" })]);
    expect(ids(await findContacts({ address: "27\u00bd Stone" }, 100, read))).toEqual(["h9"]);
    expect(filterOf(read).must.slice(1)).toEqual([{ wildcard: { address_line1: "*27*" } }, { wildcard: { address_line1: "*stone*" } }]);
  });

  it.each(["Road", "n st", "Point", "!!", "x", "1", "9".repeat(121), "27 Stone\nWren", "27\u0000Stone", "27\u007fStone", "   "])("refuses %j before any request", async (address) => {
    const read = strictProvider();
    await expect(findContacts({ address }, 100, read)).rejects.toThrow(/^Invalid input: address: /);
    expect(read).not.toHaveBeenCalled();
  });

  it("asks for a house number or street name when only street types are given", async () => {
    await expect(findContacts({ address: "North Road" }, 100, strictProvider())).rejects.toThrow(/house number or street name/);
    await expect(findContacts({ address: "x".repeat(120) }, 100, strictProvider())).resolves.toMatchObject({ total_contacts: 0 });
  });

  it("reports an API error as an error, never as no contacts", async () => {
    await expect(findContacts({ address: "27 Stone" }, 100, async () => { throw new Error("HTTP 500"); })).rejects.toThrow("HTTP 500");
    await expect(findContacts({ address: "27 Stone" }, 100, async () => ({ error: "x" }))).rejects.toThrow(/invalid contact page/);
  });
});

describe("city and ZIP are sent to JobNimbus", () => {
  it("sends the city alone as a phrase, without double spaces", async () => {
    const read = strictProvider();
    const result = await findContacts({ city: " egretville " }, 100, read);
    expect(ids(result)).toEqual(["h2", "h1", "h4"]);
    expect(result.warnings).toEqual([]);
    expect(filterOf(read)).toEqual({ must: [ACTIVE, { match_phrase: { city: "egretville" } }] });
    const spaced = strictProvider();
    expect(ids(await findContacts({ city: "st.  ibis" }, 100, spaced))).toEqual(["h3"]);
    expect(filterOf(spaced).must[1]).toEqual({ match_phrase: { city: "st. ibis" } });
  });

  it("sends the ZIP alone as a prefix, so ZIP+4 is found too", async () => {
    const read = strictProvider();
    const result = await findContacts({ zip: "00199" }, 100, read);
    expect(ids(result)).toEqual(["h2", "h1"]);
    expect(result.warnings).toEqual([]);
    expect(filterOf(read)).toEqual({ must: [ACTIVE, { prefix: { zip: "00199" } }] });
  });

  it("still checks the city and ZIP of every row", async () => {
    const everything = vi.fn(async () => ({ count: HOMES.length, results: HOMES }));
    expect(ids(await findContacts({ city: "Egretville", zip: "00198" }, 100, everything))).toEqual(["h4"]);
  });

  it("says that punctuation counts when a city finds nobody", async () => {
    const none = await findContacts({ city: "St Ibis" }, 100, strictProvider());
    expect(none.total_contacts).toBe(0);
    expect(none.warnings.join(" ")).toMatch(/city.*as JobNimbus stores it.*punctuation/i);
  });

  it("says in every city answer that other spellings are not counted", async () => {
    const mixed = [...HOMES, contact("h10", "Jo", { city: "St Ibis" })];
    const some = await findContacts({ city: "St Ibis" }, 100, strictProvider(mixed));
    expect(ids(some)).toEqual(["h10"]);
    expect(some.how_counted).toMatch(/city is compared as JobNimbus stores it.*another spelling or punctuation are not counted/i);
    expect((await findContacts({ zip: "00198" }, 100, strictProvider(mixed))).how_counted).not.toMatch(/city/i);
  });

  it("finds the newest contact of a city among more than 3,000, and says so when the city itself passes the limit", async () => {
    const many = Array.from({ length: 3_200 }, (_, i) => contact(`m${i}`, `Person ${i}`, { city: "Egretville", date_created: at(2026, 1, 1) + i }));
    const rows = [...many, contact("newest", "Last One", { city: "Ternton", zip: "00197", date_created: at(2026, 12, 1) })];
    const small = await findContacts({ city: "Ternton" }, 100, strictProvider(rows));
    expect(small).toMatchObject({ total_contacts: 1, complete: true, warnings: [] });
    const zip = await findContacts({ zip: "00197" }, 100, strictProvider(rows));
    expect(zip).toMatchObject({ total_contacts: 1, complete: true });
    const large = await findContacts({ city: "Egretville" }, 100, strictProvider(rows));
    expect(large.complete).toBe(false);
    expect(large.warnings.join(" ")).toContain("More than 3000 contacts");
  });

  const cutContact = (jnid: string) => contact(jnid, `Person ${jnid}`);
  function cutScan(kind: "short" | "empty" | "later" | "last" | "empty_last") {
    return vi.fn(async (path: string) => {
      if (path === "account/settings") return SETTINGS;
      if (path === "account/users") return USERS;
      const url = new URL(`https://x/${path}`);
      if (url.pathname !== "/contacts") throw new Error(`unexpected ${path}`);
      const from = Number(url.searchParams.get("from"));
      const size = Number(url.searchParams.get("size"));
      if (kind === "short") return { count: 5, results: [cutContact("c1")] };
      if (kind === "empty") return { count: 5, results: [] };
      if (kind === "later") {
        if (from === 0) return { count: 5, results: Array.from({ length: size }, (_, i) => cutContact(`f${i}`)) };
        return { count: 5, results: [cutContact("later")] };
      }
      if (kind === "last") {
        if (from === 0) return { count: size + 1, results: Array.from({ length: size }, (_, i) => cutContact(`f${i}`)) };
        return { count: size + 1, results: [cutContact("last")] };
      }
      if (from === 0) return { results: Array.from({ length: size }, (_, i) => cutContact(`f${i}`)) };
      return { count: size, results: [] };
    });
  }

  it.each(["short", "empty", "later"] as const)("a %s page with a higher count is incomplete and does not say More than", async (kind) => {
    const result = await findContacts({ zip: "00110", limit: 0 }, 2, cutScan(kind));
    expect(result.complete).toBe(false);
    expect(result.warnings.join(" ")).not.toMatch(/More than/);
    expect(result.warnings.join(" ")).toContain(cutPageWarning("contacts"));
  });

  it.each(["last", "empty_last"] as const)("a valid %s page stays complete", async (kind) => {
    const result = await findContacts({ zip: "00110", limit: 0 }, 2, cutScan(kind));
    expect(result.complete).toBe(true);
    expect(result.warnings.join(" ")).not.toMatch(/More than|fewer/);
  });
});

describe("the contact search does not publish the control-character patterns", () => {
  it("publishes only the patterns the model needs", () => {
    const published = JSON.stringify(z.toJSONSchema(findContactsSchema, { io: "input" }));
    expect(published).not.toContain("u0000");
    const { properties } = JSON.parse(published) as { properties: Record<string, { pattern?: string; minLength?: number; maxLength?: number }> };
    expect(Object.entries(properties).filter(([, p]) => p.pattern).map(([name]) => name)).toEqual(["created_from", "created_to", "zip"]);
    expect(properties.query).toMatchObject({ minLength: 2, maxLength: 120 });
    expect(properties.city).toMatchObject({ minLength: 1, maxLength: 128 });
  });

  it.each(["query", "workflow", "sales_rep", "city", "address"])("still refuses control characters in %s before any request", async (field) => {
    for (const bad of ["ab\ncd", "ab\u0000cd", "ab\u001fcd", "ab\u007fcd"]) {
      const read = strictProvider();
      await expect(findContacts({ [field]: bad }, 100, read)).rejects.toThrow(new RegExp(`^Invalid input: ${field}: .*control characters`, "i"));
      expect(read).not.toHaveBeenCalled();
    }
  });

  it.each(["statuses", "lead_source"])("still refuses control characters inside %s before any request", async (field) => {
    const read = strictProvider();
    await expect(findContacts({ created_from: "2026-10-01", [field]: ["ok", "ab\ncd"] }, 100, read)).rejects.toThrow(new RegExp(`^Invalid input: ${field}\\.1: .*control characters`, "i"));
    expect(read).not.toHaveBeenCalled();
  });
});

// Invented contacts and users.
describe("find a contact by its JobNimbus number", () => {
  const NUMBERED = [
    contact("n1", "Ann Number", { number: "1234" }),
    contact("n2", "Bo Number", { number: "12345", date_created: at(2026, 10, 6) }),
    contact("n3", "Cy Number", { number: "1234", is_active: false, date_created: at(2026, 10, 7) }),
  ];

  it("sends the number as a term with the stored string type, as the only filter", async () => {
    const read = strictProvider(NUMBERED);
    const result = await findContacts({ number: "1234" }, 100, read);
    expect(ids(result)).toEqual(["n1"]);
    expect(result).toMatchObject({ total_contacts: 1, complete: true, warnings: [], filters: { number: "1234" } });
    expect(read).toHaveBeenCalledOnce();
    expect(filterOf(read)).toEqual({ must: [ACTIVE, { term: { number: "1234" } }] });
  });

  it("strips a leading # and spaces", async () => {
    for (const typed of ["#1234", " # 1234 ", "12 34"]) {
      const read = strictProvider(NUMBERED);
      expect(ids(await findContacts({ number: typed }, 100, read))).toEqual(["n1"]);
      expect(filterOf(read).must[1]).toEqual({ term: { number: "1234" } });
    }
  });

  it("drops a wrong row the provider returns: another number, a longer number or an inactive contact", async () => {
    const everything = vi.fn(async () => ({ count: NUMBERED.length, results: NUMBERED }));
    expect(ids(await findContacts({ number: "1234" }, 100, everything))).toEqual(["n1"]);
    expect(ids(await findContacts({ number: "123" }, 100, everything))).toEqual([]);
    // A number stored as an integer still compares.
    const integer = vi.fn(async () => ({ count: 1, results: [contact("n4", "Di Number", { number: 1234 })] }));
    expect(ids(await findContacts({ number: "1234" }, 100, integer))).toEqual(["n4"]);
  });

  it("combines with a name", async () => {
    const read = strictProvider(NUMBERED);
    expect(ids(await findContacts({ number: "1234", query: "Bo Number" }, 100, read))).toEqual([]);
    expect(filterOf(read)).toEqual({ must: [ACTIVE, { term: { number: "1234" } }], should: [{ match_phrase: { display_name: "Bo Number" } }, { match_phrase: { company: "Bo Number" } }], minimum_should_match: 1 });
    expect(ids(await findContacts({ number: "1234", query: "Ann Number" }, 100, strictProvider(NUMBERED)))).toEqual(["n1"]);
  });

  it.each(["", "#", "abc", "12a4", "1234567890123", "-1234", "12.34", "##1234", "x".repeat(33), "12\n34", "#\t1234", "12\u000034"])("refuses %j before any request", async (number) => {
    const read = strictProvider(NUMBERED);
    await expect(findContacts({ number }, 100, read)).rejects.toThrow(/^Invalid input: number: /);
    expect(read).not.toHaveBeenCalled();
  });

  it("publishes no pattern for number and says it is not the jnid", () => {
    const { properties } = z.toJSONSchema(findContactsSchema, { io: "input" }) as { properties: Record<string, { pattern?: string; description?: string; maxLength?: number }> };
    expect(properties.number).toMatchObject({ maxLength: 32 });
    expect(properties.number!.pattern).toBeUndefined();
    expect(properties.number!.description).toMatch(/number shown in JobNimbus.*not its jnid/);
  });
});

describe("contacts by sales rep are filtered by JobNimbus", () => {
  const OWNED = [
    contact("r1", "One", { sales_rep: "u1", sales_rep_name: "Jordan Rivera" }),
    contact("r2", "Two", { sales_rep: "u2", sales_rep_name: "Riley Chen", date_created: at(2026, 10, 6) }),
    contact("r3", "Three", { sales_rep: "u3", sales_rep_name: "Riley Chenburg", date_created: at(2026, 10, 7) }),
    contact("r4", "Four", { sales_rep: null, sales_rep_name: null, date_created: at(2026, 10, 8) }),
  ];

  it("resolves the name to user IDs before the contact read and sends them as terms", async () => {
    const read = strictProvider(OWNED);
    const result = await findContacts({ sales_rep: "Jordan" }, 100, read);
    expect(ids(result)).toEqual(["r1"]);
    expect(result).toMatchObject({ complete: true, warnings: [], filters: { sales_rep: "Jordan" } });
    expect(pathsOf(read)).toEqual(["account/users", "contacts"]);
    expect(filterOf(read, 1)).toEqual({ must: [ACTIVE, { terms: { sales_rep: ["u1"] } }] });
  });

  it("accepts a user ID", async () => {
    const read = strictProvider(OWNED);
    expect(ids(await findContacts({ sales_rep: "u2" }, 100, read))).toEqual(["r2"]);
    expect(filterOf(read, 1).must[1]).toEqual({ terms: { sales_rep: ["u2"] } });
  });

  it("includes every user a name matches, inactive ones too, and warns", async () => {
    const read = strictProvider(OWNED);
    const result = await findContacts({ sales_rep: "riley chen" }, 100, read);
    expect(ids(result)).toEqual(["r3", "r2"]);
    expect(filterOf(read, 1).must[1]).toEqual({ terms: { sales_rep: ["u2", "u3"] } });
    expect(result.warnings).toEqual([expect.stringMatching(/matched 2 users \(Riley Chen, Riley Chenburg\); contacts of all of them are included/)]);
  });

  it("refuses a name that matches no user, listing the active users, and reads no contact", async () => {
    const read = strictProvider(OWNED);
    await expect(findContacts({ sales_rep: "Zed" }, 100, read))
      .rejects.toThrow(/sales_rep "Zed" matched no JobNimbus user\. Active users: Jordan Rivera, Riley Chen, Rae Nobody\. Nothing was searched/);
    expect(pathsOf(read)).toEqual(["account/users"]);
  });

  it("is an error, never zero contacts, when the user directory cannot be read", async () => {
    const read = vi.fn(async (path: string) => { if (path === "account/users") throw new Error("HTTP 500"); return { count: 0, results: [] }; });
    await expect(findContacts({ sales_rep: "Jordan" }, 100, read)).rejects.toThrow(/user directory could not be read.*Nothing was searched/);
    expect(read).toHaveBeenCalledOnce();
    const invalid = vi.fn(async (path: string) => (path === "account/users" ? { users: "x" } : { count: 0, results: [] }));
    await expect(findContacts({ sales_rep: "Jordan" }, 100, invalid)).rejects.toThrow(/user directory could not be read/);
  });

  it("drops a row of another sales rep that the provider returns", async () => {
    const everything = vi.fn(async (path: string) => (path === "account/users" ? USERS : { count: OWNED.length, results: OWNED }));
    expect(ids(await findContacts({ sales_rep: "Jordan" }, 100, everything))).toEqual(["r1"]);
    // A matching name with another ID is not the same person.
    const renamed = vi.fn(async (path: string) => (path === "account/users" ? USERS : { count: 1, results: [contact("r5", "Five", { sales_rep: "u9", sales_rep_name: "Jordan Rivera" })] }));
    expect(ids(await findContacts({ sales_rep: "Jordan" }, 100, renamed))).toEqual([]);
  });

  it("checks every contact of a rep with more than 3,000 contacts in all", async () => {
    const many = Array.from({ length: 3_200 }, (_, i) => contact(`m${i}`, `Person ${i}`, { sales_rep: "u2", sales_rep_name: "Riley Chen", date_created: at(2026, 1, 1) + i }));
    const rows = [...many, contact("mine", "Mine", { sales_rep: "u4", sales_rep_name: "Rae Nobody", date_created: at(2026, 12, 1) })];
    const result = await findContacts({ sales_rep: "Rae", limit: 0 }, 100, strictProvider(rows));
    expect(result).toMatchObject({ total_contacts: 1, complete: true, warnings: [] });
  });
});
