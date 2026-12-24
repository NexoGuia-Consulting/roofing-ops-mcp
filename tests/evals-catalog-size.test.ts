import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCatalog, profileOf } from "../scripts/evals/catalog.mjs";
import { BUCKETS, measureCatalog, measureTool, schemaDescriptionLength, tokens } from "../scripts/evals/catalog-size.mjs";

const ROOT = join(__dirname, "..");
const BASELINE = JSON.parse(readFileSync(join(ROOT, "evals/catalog/baseline.json"), "utf8"));

describe("evaluation catalog size", () => {
  it("adds the buckets up to each tool's compact JSON length", () => {
    for (const tool of profileOf(BASELINE, "ops-podium").tools) {
      const size = measureTool(tool);
      const sum = BUCKETS.reduce((total: number, bucket: string) => total + size.characters[bucket as keyof typeof size.characters], 0);
      expect(sum, tool.name).toBe(JSON.stringify(tool).length);
      expect(size.total, tool.name).toBe(JSON.stringify(tool).length);
      for (const bucket of BUCKETS) expect(size.characters[bucket as keyof typeof size.characters], `${tool.name} ${bucket}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("matches the dump: totals are the sum of the tools' JSON, instructions their length", () => {
    for (const name of ["readonly", "ops", "ops-podium"]) {
      const profile = profileOf(BASELINE, name);
      const size = measureCatalog(profile);
      const characters = profile.tools.reduce((total: number, tool: Record<string, unknown>) => total + JSON.stringify(tool).length, 0);
      expect(size.tools).toBe(profile.tools.length);
      expect(size.totalCharacters).toBe(characters);
      expect(size.totalTokens).toBe(Math.round(characters / 4));
      expect(Object.values(size.buckets).reduce((total, value) => total + value, 0)).toBe(characters);
      expect(size.instructionsCharacters).toBe(profile.instructions.length);
      expect(size.perTool.reduce((total: number, tool: { total: number }) => total + tool.total, 0)).toBe(characters);
    }
  });

  it("records the committed baseline's numbers (written outside git, so its commit is unknown)", () => {
    expect(BASELINE.commit).toBe("unknown");
    const ops = measureCatalog(profileOf(BASELINE, "ops-podium"));
    expect(ops.tools).toBe(49);
    expect(ops.totalCharacters).toBe(90_304);
    expect(ops.totalTokens).toBe(22_576);
    expect(ops.instructionsCharacters).toBe(5_169);
    expect(measureCatalog(profileOf(BASELINE, "readonly")).totalTokens).toBe(6_707);
    expect(measureCatalog(profileOf(BASELINE, "ops")).totalTokens).toBe(16_404);
  });

  it("counts schema descriptions, not properties named description", () => {
    const schema = {
      type: "object",
      description: "top",
      properties: {
        description: { type: "string", description: "the note" },
        nested: { type: "object", properties: { x: { type: "string", description: "x" } } },
        list: { type: "array", items: { type: "string", description: "item" } },
        either: { anyOf: [{ type: "string", description: "a" }] },
      },
    };
    const expected = ["top", "the note", "x", "item", "a"].reduce((total, text) => total + JSON.stringify(text).length, 0);
    expect(schemaDescriptionLength(schema)).toBe(expected);
  });

  it("puts a tool's description, annotations and output schema in their own buckets", () => {
    const tool = {
      name: "t",
      title: "T",
      description: "Does a thing",
      inputSchema: { type: "object", properties: { a: { type: "string", description: "A" } } },
      outputSchema: { type: "object" },
      annotations: { readOnlyHint: true },
    };
    const size = measureTool(tool);
    expect(size.characters.description).toBe(JSON.stringify("Does a thing").length);
    expect(size.characters.parameterDescriptions).toBe(JSON.stringify("A").length);
    expect(size.characters.schemaStructure).toBe(JSON.stringify(tool.inputSchema).length - JSON.stringify("A").length);
    expect(size.characters.outputSchema).toBe(JSON.stringify(tool.outputSchema).length);
    expect(size.characters.annotations).toBe(JSON.stringify(tool.annotations).length);
    expect(tokens(10)).toBe(3);
  });

  it("dumps three nested catalogs from the code, with the server's instructions", async () => {
    const catalog = await buildCatalog({ commit: "test", now: new Date("2026-12-08T12:00:00Z") });
    expect(catalog.format).toBe("ops-eval-catalog/1");
    expect(catalog.generated_at).toBe("2026-12-08T12:00:00.000Z");
    const names = (profile: string) => profileOf(catalog, profile).tools.map((tool) => tool.name as string);
    const readonly = names("readonly");
    const ops = names("ops");
    const podium = names("ops-podium");
    expect(readonly.every((name) => ops.includes(name))).toBe(true);
    expect(ops.every((name) => podium.includes(name))).toBe(true);
    expect(podium.some((name) => name.startsWith("podium_"))).toBe(true);
    expect(ops.some((name) => name.startsWith("podium_"))).toBe(false);
    for (const profile of ["readonly", "ops", "ops-podium"]) expect(profileOf(catalog, profile).instructions.length).toBeGreaterThan(100);
  });

  it("refuses a file that is not a catalog, or a missing profile", () => {
    expect(() => profileOf({ format: "other" }, "ops")).toThrow(/Not a catalog file/);
    expect(() => profileOf({ ...BASELINE, profiles: { ops: BASELINE.profiles.ops } }, "readonly")).toThrow(/no profile "readonly"/);
  });
});
