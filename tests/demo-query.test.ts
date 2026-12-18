import { describe, expect, it } from "vitest";
import { DemoBadRequest, listRows, matchesFilter, parseFilter, parseListParams, project, valuesAt } from "../src/demo/query.js";

/**
 * The subset of the JobNimbus list filter that this server's code sends, as
 * the demo answers it. Anything else is a visible 400 (DemoBadRequest).
 */

const ROWS = [
  { jnid: "a", name: "418 Birch Ln", city: "Maple Hollow", zip: "00110", status_name: "Estimate Sent", record_type_name: "Email", total: 100, is_active: true, date_created: 30,
    primary: { id: "job-1", type: "job", new_status: 104 }, related: [{ id: "job-1", type: "job" }, { id: "contact-1", type: "contact" }], owners: [{ id: "user-1" }, { id: "user-2" }] },
  { jnid: "b", name: "12 Aspen Ct", city: "Cedar  Ridge", zip: "00128", status_name: "Lead", record_type_name: "Note", total: 250, is_active: false, date_created: 10,
    primary: { id: "job-2", type: "job", new_status: 101 }, related: [{ id: "job-2", type: "job" }], owners: [] },
  { jnid: "c", name: "7 Hickory St (rear)", city: "Maple Hollow", zip: "00010", status_name: "lead", record_type_name: "email", is_active: true, date_created: 20,
    primary: { id: "contact-3", type: "contact" }, related: [], owners: [{ id: "user-2" }] },
];

const ids = (filter: unknown) => ROWS.filter((row) => matchesFilter(row, parseFilter(JSON.stringify(filter)))).map((row) => row.jnid);

describe("demo filter clauses", () => {
  it("term compares strings without case, and numbers and booleans exactly", () => {
    expect(ids({ must: [{ term: { record_type_name: "EMAIL" } }] })).toEqual(["a", "c"]);
    expect(ids({ must: [{ term: { total: 100 } }] })).toEqual(["a"]);
    expect(ids({ must: [{ term: { total: "100" } }] })).toEqual([]);
    expect(ids({ must: [{ term: { is_active: false } }] })).toEqual(["b"]);
    expect(ids({ must: [{ term: { missing_field: "x" } }] })).toEqual([]);
  });

  it("terms matches any of its values", () => {
    expect(ids({ must: [{ terms: { status_name: ["Lead", "Signed Contract"] } }] })).toEqual(["b", "c"]);
    expect(ids({ must: [{ terms: { jnid: ["a", "c"] } }] })).toEqual(["a", "c"]);
    expect(ids({ must: [{ terms: { jnid: [] } }] })).toEqual([]);
  });

  it("range checks each of its four bounds on numbers; a missing or text value never matches", () => {
    expect(ids({ must: [{ range: { date_created: { gte: 20 } } }] })).toEqual(["a", "c"]);
    expect(ids({ must: [{ range: { date_created: { gt: 20 } } }] })).toEqual(["a"]);
    expect(ids({ must: [{ range: { date_created: { lte: 20 } } }] })).toEqual(["b", "c"]);
    expect(ids({ must: [{ range: { date_created: { lt: 20 } } }] })).toEqual(["b"]);
    expect(ids({ must: [{ range: { date_created: { gte: 10, lt: 30 } } }] })).toEqual(["b", "c"]);
    expect(ids({ must: [{ range: { total: { gte: 0 } } }] })).toEqual(["a", "b"]);
    expect(ids({ must: [{ range: { name: { gte: 0 } } }] })).toEqual([]);
  });

  it("match_phrase compares the whole value, ignoring case and repeated spaces", () => {
    expect(ids({ must: [{ match_phrase: { city: "cedar ridge" } }] })).toEqual(["b"]);
    expect(ids({ must: [{ match_phrase: { name: " 418 BIRCH  LN " } }] })).toEqual(["a"]);
    expect(ids({ must: [{ match_phrase: { name: "418 Birch" } }] })).toEqual([]);
  });

  it("wildcard matches the whole value with * and ?, without case, and treats other characters literally", () => {
    expect(ids({ must: [{ wildcard: { name: "*birch*" } }] })).toEqual(["a"]);
    expect(ids({ must: [{ wildcard: { name: "12 aspen c?" } }] })).toEqual(["b"]);
    expect(ids({ must: [{ wildcard: { name: "birch*" } }] })).toEqual([]);
    expect(ids({ must: [{ wildcard: { name: "*(rear)" } }] })).toEqual(["c"]);
    expect(ids({ must: [{ wildcard: { name: "7 hickory st .*" } }] })).toEqual([]);
  });

  it("prefix matches the start of the value", () => {
    expect(ids({ must: [{ prefix: { zip: "001" } }] })).toEqual(["a", "b"]);
    expect(ids({ must: [{ prefix: { zip: "0011" } }] })).toEqual(["a"]);
  });

  it("follows dotted paths through objects and arrays: any element may match", () => {
    expect(ids({ must: [{ term: { "related.id": "contact-1" } }] })).toEqual(["a"]);
    expect(ids({ must: [{ term: { "owners.id": "user-2" } }] })).toEqual(["a", "c"]);
    expect(ids({ must: [{ terms: { "primary.new_status": [101, 104] } }] })).toEqual(["a", "b"]);
    expect(ids({ must: [{ term: { "primary.type": "contact" } }] })).toEqual(["c"]);
    expect(valuesAt(ROWS[0]!, "related.id")).toEqual(["job-1", "contact-1"]);
    expect(valuesAt(ROWS[1]!, "owners.id")).toEqual([]);
  });
});

describe("demo boolean filter", () => {
  it("must needs every clause, must_not none of them", () => {
    expect(ids({ must: [{ term: { city: "maple hollow" } }, { term: { is_active: true } }] })).toEqual(["a", "c"]);
    expect(ids({ must: [{ term: { is_active: true } }], must_not: [{ term: { record_type_name: "Email" } }] })).toEqual([]);
    expect(ids({ must_not: [{ term: { is_active: true } }] })).toEqual(["b"]);
  });

  it("should alone needs one clause by default; beside must or must_not it needs none", () => {
    expect(ids({ should: [{ term: { "primary.id": "job-2" } }, { term: { "related.id": "job-1" } }] })).toEqual(["a", "b"]);
    expect(ids({ must: [{ term: { is_active: true } }], should: [{ term: { "primary.id": "job-2" } }] })).toEqual(["a", "c"]);
  });

  it("minimum_should_match sets how many should clauses must match", () => {
    const should = [{ term: { is_active: true } }, { term: { city: "Maple Hollow" } }, { term: { zip: "00110" } }];
    expect(ids({ should, minimum_should_match: 1 })).toEqual(["a", "c"]);
    expect(ids({ should, minimum_should_match: 3 })).toEqual(["a"]);
    expect(ids({ must: [{ term: { is_active: true } }], should: [{ term: { zip: "00110" } }], minimum_should_match: 1 })).toEqual(["a"]);
  });

  it("an empty filter matches every row", () => {
    expect(ids({})).toEqual(["a", "b", "c"]);
  });
});

describe("demo filter errors (HTTP 400)", () => {
  it.each([
    ["invalid JSON", "{must:"],
    ["a filter that is not an object", "[]"],
    ["an unknown top-level key", JSON.stringify({ filter: [] })],
    ["a nested bool clause", JSON.stringify({ must: [{ bool: { must: [] } }] })],
    ["an exists clause", JSON.stringify({ must: [{ exists: { field: "zip" } }] })],
    ["a match clause", JSON.stringify({ should: [{ match: { name: "birch" } }] })],
    ["a clause with two operators", JSON.stringify({ must: [{ term: { a: 1 }, terms: { b: [1] } }] })],
    ["a clause with two fields", JSON.stringify({ must: [{ term: { a: 1, b: 2 } }] })],
    ["must that is not a list", JSON.stringify({ must: { term: { a: 1 } } })],
    ["terms without a list", JSON.stringify({ must: [{ terms: { a: 1 } }] })],
    ["a term on an object", JSON.stringify({ must: [{ term: { a: { b: 1 } } }] })],
    ["a range with an unknown bound", JSON.stringify({ must: [{ range: { a: { from: 1 } } }] })],
    ["a range with a text bound", JSON.stringify({ must: [{ range: { a: { gte: "2026-01-01" } } }] })],
    ["a range without bounds", JSON.stringify({ must: [{ range: { a: {} } }] })],
    ["a phrase that is not text", JSON.stringify({ must: [{ match_phrase: { a: 5 } }] })],
    ["a negative minimum_should_match", JSON.stringify({ should: [], minimum_should_match: -1 })],
  ])("refuses %s", (_label, text) => {
    expect(() => parseFilter(text)).toThrow(DemoBadRequest);
  });

  it("names the unsupported clause", () => {
    expect(() => parseFilter(JSON.stringify({ must: [{ exists: { field: "zip" } }] }))).toThrow(/unsupported filter clause "exists"/);
  });
});

describe("demo list parameters", () => {
  const rows = [
    { jnid: "r3", n: 2, s: "beta", date_created: 300 },
    { jnid: "r1", n: 1, s: "Alpha", date_created: 100 },
    { jnid: "r4", s: "gamma", date_created: 400 },
    { jnid: "r2", n: 2, s: "epsilon", date_created: 200 },
  ];
  const list = (query: Record<string, string>) => listRows(rows, parseListParams(new URLSearchParams(query)));
  const order = (query: Record<string, string>) => list(query).results.map((row) => row.jnid);

  it("sorts by date_created, newest first, when no sort is given", () => {
    expect(order({})).toEqual(["r4", "r3", "r2", "r1"]);
  });

  it("sorts by any top-level field, missing values last, ties by jnid", () => {
    expect(order({ sort_field: "n", sort_direction: "asc" })).toEqual(["r1", "r2", "r3", "r4"]);
    expect(order({ sort_field: "n", sort_direction: "desc" })).toEqual(["r2", "r3", "r1", "r4"]);
    expect(order({ sort_field: "s", sort_direction: "asc" })).toEqual(["r1", "r3", "r2", "r4"]);
    expect(order({ sort_field: "n" })).toEqual(["r1", "r2", "r3", "r4"]);
  });

  it("pages with from and size, and counts every match before paging", () => {
    expect(list({ sort_field: "date_created", sort_direction: "asc", from: "1", size: "2" })).toEqual({ count: 4, results: [rows[3], rows[0]] });
    expect(list({ from: "10" })).toEqual({ count: 4, results: [] });
    expect(list({ size: "0" })).toEqual({ count: 4, results: [] });
  });

  it("returns 10 rows by default and at most 1000", () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ jnid: `x${String(i).padStart(4, "0")}`, date_created: i }));
    expect(listRows(many, parseListParams(new URLSearchParams())).results).toHaveLength(10);
    expect(listRows(many, parseListParams(new URLSearchParams({ size: "5000" }))).results).toHaveLength(1000);
  });

  it("filters before counting", () => {
    expect(list({ filter: JSON.stringify({ must: [{ term: { n: 2 } }] }) })).toEqual({ count: 2, results: [rows[0], rows[3]] });
  });

  it("projects the requested top-level fields, always with jnid", () => {
    expect(list({ fields: "s,missing", size: "1" }).results).toEqual([{ jnid: "r4", s: "gamma" }]);
    expect(project({ jnid: "a", b: 1, c: { d: 2 } }, ["c"])).toEqual({ jnid: "a", c: { d: 2 } });
    expect(project({ jnid: "a", b: 1 }, undefined)).toEqual({ jnid: "a", b: 1 });
  });

  it.each([
    ["an unknown parameter", { page: "2" }],
    ["a size that is not a number", { size: "ten" }],
    ["a negative from", { from: "-1" }],
    ["an unknown sort direction", { sort_field: "n", sort_direction: "up" }],
    ["an invalid filter", { filter: "{" }],
  ])("refuses %s", (_label, query) => {
    expect(() => parseListParams(new URLSearchParams(query))).toThrow(DemoBadRequest);
  });
});
