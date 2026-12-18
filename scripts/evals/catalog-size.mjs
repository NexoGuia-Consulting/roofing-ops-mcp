// Measures how much a catalog costs a client that loads it whole, per tool and
// in total, in the buckets below. Tokens are estimated as
// characters / 4 of the compact JSON a client receives.
//
// Buckets (they add up exactly to each tool's compact JSON length):
//   description             the tool's `description` string (JSON-encoded, quotes included)
//   parameterDescriptions   every `description` string inside `inputSchema` (JSON-encoded)
//   schemaStructure         the rest of `inputSchema` (types, bounds, keys, `$schema`, punctuation)
//   outputSchema            `outputSchema`, when a tool has one
//   annotations             the `annotations` object
//   namesAndOther           everything else: name, title, other keys, braces and commas
//
// Run from the repository root:
//   pnpm eval:size                              measures the current code (all three profiles)
//   pnpm eval:size -- <catalog.json>            measures a catalog file instead
//   pnpm eval:size -- --json                    prints JSON instead of tables
//   pnpm eval:size -- --top 10                  how many of the heaviest tools to list (default 10)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BUCKETS = ["description", "parameterDescriptions", "schemaStructure", "outputSchema", "annotations", "namesAndOther"];

/** Characters / 4, rounded to the nearest token. */
export const tokens = (characters) => Math.round(characters / 4);

const encodedLength = (value) => (value === undefined ? 0 : JSON.stringify(value).length);

/**
 * Sum of the JSON-encoded lengths of every `description` string that is a
 * schema keyword (not a property that happens to be named "description").
 */
export function schemaDescriptionLength(schema) {
  if (Array.isArray(schema)) return schema.reduce((sum, item) => sum + schemaDescriptionLength(item), 0);
  if (!schema || typeof schema !== "object") return 0;
  let total = typeof schema.description === "string" ? encodedLength(schema.description) : 0;
  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties" || key === "patternProperties" || key === "$defs" || key === "definitions") {
      if (value && typeof value === "object") {
        for (const child of Object.values(value)) total += schemaDescriptionLength(child);
      }
    } else if (["items", "additionalProperties", "not", "anyOf", "oneOf", "allOf", "prefixItems"].includes(key)) {
      total += schemaDescriptionLength(value);
    }
  }
  return total;
}

/** One tool's size in characters, by bucket, plus its total. */
export function measureTool(tool) {
  const total = JSON.stringify(tool).length;
  const description = encodedLength(tool.description);
  const inputSchema = encodedLength(tool.inputSchema);
  const parameterDescriptions = schemaDescriptionLength(tool.inputSchema);
  const outputSchema = encodedLength(tool.outputSchema);
  const annotations = encodedLength(tool.annotations);
  const characters = {
    description,
    parameterDescriptions,
    schemaStructure: inputSchema - parameterDescriptions,
    outputSchema,
    annotations,
    namesAndOther: total - description - inputSchema - outputSchema - annotations,
  };
  return { name: tool.name, total, characters };
}

/**
 * A catalog's size: per tool, by bucket, in total, and the instructions.
 * `totalCharacters` is the sum of the tools' compact JSON lengths; the array
 * brackets and commas between tools are not counted.
 */
export function measureCatalog({ tools, instructions = "" }) {
  const perTool = tools.map(measureTool);
  const buckets = Object.fromEntries(BUCKETS.map((bucket) => [bucket, 0]));
  let totalCharacters = 0;
  for (const tool of perTool) {
    totalCharacters += tool.total;
    for (const bucket of BUCKETS) buckets[bucket] += tool.characters[bucket];
  }
  return {
    tools: perTool.length,
    totalCharacters,
    totalTokens: tokens(totalCharacters),
    buckets,
    bucketTokens: Object.fromEntries(BUCKETS.map((bucket) => [bucket, tokens(buckets[bucket])])),
    instructionsCharacters: instructions.length,
    instructionsTokens: tokens(instructions.length),
    perTool: perTool.map((tool) => ({ ...tool, tokens: tokens(tool.total) })),
  };
}

function printProfile(label, size, top) {
  console.log(`\n${label}: ${size.tools} tools, about ${size.totalTokens} definition tokens (${size.totalCharacters} characters); instructions about ${size.instructionsTokens} tokens (${size.instructionsCharacters} characters)`);
  console.table(BUCKETS.filter((bucket) => size.buckets[bucket] > 0).map((bucket) => ({
    bucket,
    characters: size.buckets[bucket],
    tokens: size.bucketTokens[bucket],
    share: `${((100 * size.buckets[bucket]) / size.totalCharacters).toFixed(1)}%`,
  })));
  const heaviest = [...size.perTool].sort((a, b) => b.total - a.total).slice(0, top);
  console.table(heaviest.map((tool) => ({
    tool: tool.name,
    tokens: tool.tokens,
    description: tokens(tool.characters.description),
    "parameter descriptions": tokens(tool.characters.parameterDescriptions),
    "schema structure": tokens(tool.characters.schemaStructure),
  })));
}

async function main(argv) {
  const json = argv.includes("--json");
  const topIndex = argv.indexOf("--top");
  const top = topIndex >= 0 ? Math.max(1, Number.parseInt(argv[topIndex + 1] ?? "10", 10) || 10) : 10;
  const file = argv.find((arg, index) => !arg.startsWith("--") && argv[index - 1] !== "--top");
  let catalog;
  if (file) {
    catalog = JSON.parse(readFileSync(resolve(file), "utf8"));
  } else {
    const { buildCatalog } = await import("./catalog.mjs");
    catalog = await buildCatalog();
  }
  const { profileOf } = await import("./catalog.mjs");
  const result = {};
  for (const name of Object.keys(catalog.profiles ?? {})) result[name] = measureCatalog(profileOf(catalog, name));
  if (json) {
    console.log(JSON.stringify({ commit: catalog.commit, profiles: result }, null, 2));
    return;
  }
  console.log(`eval size: catalog of commit ${catalog.commit ?? "unknown"}; tokens = characters / 4`);
  for (const [name, size] of Object.entries(result)) printProfile(name, size, top);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
