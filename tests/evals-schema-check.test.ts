import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCatalog } from "../scripts/evals/catalog.mjs";
import { checkSchema, unsupportedKeywords } from "../scripts/evals/schema-check.mjs";

const ROOT = join(__dirname, "..");

describe("evaluation schema check: coverage of the catalog", () => {
  it("handles every keyword and format the current catalog uses, in every profile", async () => {
    const catalog = await buildCatalog({ commit: "test" });
    const unsupported = new Set<string>();
    for (const profile of Object.values(catalog.profiles)) {
      for (const tool of profile.tools) {
        for (const keyword of unsupportedKeywords(tool.inputSchema ?? {})) unsupported.add(`${tool.name}: ${keyword}`);
      }
    }
    expect([...unsupported], "Teach scripts/evals/schema-check.mjs the new keyword before using it").toEqual([]);
  });

  it("handles every keyword of the committed baseline catalog", () => {
    const baseline = JSON.parse(readFileSync(join(ROOT, "evals/catalog/baseline.json"), "utf8"));
    const tools = baseline.profiles["ops-podium"].tools as Array<{ inputSchema: object }>;
    expect(tools.flatMap((tool) => unsupportedKeywords(tool.inputSchema))).toEqual([]);
  });

  it("reports keywords and formats it does not handle", () => {
    const schema = {
      type: "object",
      properties: {
        a: { allOf: [{ type: "string" }] },
        b: { type: "string", format: "uri" },
        // A property named like a keyword is not a keyword.
        format: { type: "string" },
        description: { type: "string", description: "fine" },
      },
      patternProperties: {},
    };
    expect(unsupportedKeywords(schema)).toEqual(["allOf", "format:uri", "patternProperties"]);
  });
});

describe("evaluation schema check: what it accepts and rejects", () => {
  const object = {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, maxLength: 5, pattern: "^[^\\u0000-\\u001f\\u007f]+$", description: "text" },
      limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
      ratio: { type: "number", exclusiveMinimum: 0 },
      mode: { type: "string", enum: ["a", "b"] },
      fixed: { const: "x" },
      tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 },
      email: { type: "string", format: "email" },
      id: { type: "string", format: "uuid" },
      when: { type: "string", format: "date-time" },
      either: { anyOf: [{ type: "string" }, { type: "integer" }] },
      exactly: { oneOf: [{ type: "integer" }, { type: "number", minimum: 5 }] },
    },
    required: ["query"],
    additionalProperties: false,
  };

  it("accepts valid arguments", () => {
    expect(checkSchema(object, {
      query: "abc",
      limit: 10,
      ratio: 0.5,
      mode: "b",
      fixed: "x",
      tags: ["one", "two"],
      email: "pat@example.com",
      id: "123e4567-e89b-12d3-a456-426614174000",
      when: "2026-12-08T10:00:00-05:00",
      either: 3,
      exactly: 2,
    })).toEqual([]);
  });

  it.each([
    ["a missing required key", {}, "missing required \"query\""],
    ["an unknown key", { query: "a", extra: 1 }, "unknown key \"extra\""],
    ["a wrong type", { query: 5 }, "query: expected string, got integer"],
    ["a non-integer", { query: "a", limit: 1.5 }, "limit: expected integer, got number"],
    ["below the minimum", { query: "a", limit: 0 }, "limit: must be >= 1"],
    ["above the maximum", { query: "a", limit: 11 }, "limit: must be <= 10"],
    ["at an exclusive minimum", { query: "a", ratio: 0 }, "ratio: must be > 0"],
    ["too short", { query: "" }, "query: shorter than 1 characters"],
    ["too long", { query: "abcdef" }, "query: longer than 5 characters"],
    ["a control character", { query: "a\u0001" }, "query: does not match the pattern"],
    ["outside the enum", { query: "a", mode: "c" }, "mode: must be one of \"a\", \"b\""],
    ["not the const", { query: "a", fixed: "y" }, "fixed: must be \"x\""],
    ["too few items", { query: "a", tags: [] }, "tags: fewer than 1 items"],
    ["too many items", { query: "a", tags: ["1", "2", "3"] }, "tags: more than 2 items"],
    ["a bad item", { query: "a", tags: [1] }, "tags.0: expected string, got integer"],
    ["a bad email", { query: "a", email: "not an email" }, "email: not a valid email"],
    ["a bad uuid", { query: "a", id: "123" }, "id: not a valid uuid"],
    ["a bad date-time", { query: "a", when: "2026-12-08" }, "when: not a valid date-time"],
    ["an impossible date-time", { query: "a", when: "2026-13-08T10:00:00Z" }, "when: not a valid date-time"],
    ["no anyOf form", { query: "a", either: true }, "either: matches none of the accepted forms"],
    ["two oneOf forms", { query: "a", exactly: 6 }, "exactly: must match exactly one accepted form (matches 2)"],
  ])("rejects %s", (_label, value, expected) => {
    const errors = checkSchema(object, value);
    expect(errors.some((error: string) => error.includes(expected)), errors.join(" | ")).toBe(true);
  });

  it("counts string length in code points, as JSON Schema does", () => {
    expect(checkSchema({ type: "string", maxLength: 2 }, "😀😀")).toEqual([]);
  });

  it("treats a number type as accepting integers", () => {
    expect(checkSchema({ type: "number" }, 3)).toEqual([]);
  });

  it("rejects a non-object for an object schema", () => {
    expect(checkSchema(object, [])).toEqual(["(arguments): expected object, got array"]);
  });

  it("accepts real arguments for a real catalog tool and rejects a wrong enum", async () => {
    const catalog = await buildCatalog({ commit: "test" });
    const search = catalog.profiles["ops-podium"]!.tools.find((tool) => tool.name === "jobnimbus_search_jobs")!;
    expect(checkSchema(search.inputSchema, { query: "Harbor Lane", limit: 10 })).toEqual([]);
    expect(checkSchema(search.inputSchema, { query: "Harbor Lane", field: "street" }).length).toBe(1);
    expect(checkSchema(search.inputSchema, {}).length).toBe(1);
  });
});
