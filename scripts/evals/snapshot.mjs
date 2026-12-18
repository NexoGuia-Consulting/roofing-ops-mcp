// The `tools/list` snapshot: what clients see, committed in
// evals/catalog/snapshot.json and compared with the code by
// tests/tools-list-snapshot.test.ts on every `pnpm check`. A change to a tool's
// name, title, description, input or output schema or annotations, to the tool
// order, or to the server instructions fails that test until the snapshot is
// updated on purpose in the same pull request:
//   pnpm snapshot:update
//
// Built with the catalog dump of scripts/evals/catalog.mjs: no
// network, no credentials. Profiles: readonly, ops, and ops with Podium.
// Normalized: object keys sorted at every level, so key order alone never
// shows as a change; array order (tool order, enum values, `required`) is kept.
// No commit or date in the file, so it changes only when the catalog does.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROFILE_NAMES, buildProfileCatalog } from "./catalog.mjs";

export const SNAPSHOT_FORMAT = "ops-tools-snapshot/1";
export const UPDATE_COMMAND = "pnpm snapshot:update";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const SNAPSHOT_PATH = join(ROOT, "evals", "catalog", "snapshot.json");

/** A deep copy with object keys sorted at every level; arrays keep their order. */
export function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) sorted[key] = normalize(value[key]);
    }
    return sorted;
  }
  return value;
}

/** Builds the normalized snapshot of every profile from the code. */
export async function buildSnapshot() {
  const profiles = {};
  for (const name of PROFILE_NAMES) profiles[name] = await buildProfileCatalog(name);
  return normalize({ format: SNAPSHOT_FORMAT, profiles });
}

/** The snapshot file's text: two-space JSON and a final newline. */
export function serializeSnapshot(snapshot) {
  return `${JSON.stringify(normalize(snapshot), null, 2)}\n`;
}

/**
 * Whether the committed file's text is byte for byte what the update command
 * writes for `snapshot`: same content, sorted keys, two-space indentation and
 * a final newline. A reformatted or hand-reordered file with the same content
 * fails here, so the next update does not rewrite it as an unrelated diff.
 */
export function isCanonicalText(text, snapshot) {
  return text === serializeSnapshot(snapshot);
}

/** Reads and checks the committed snapshot file. */
export function readSnapshot(path = SNAPSHOT_PATH) {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed?.format !== SNAPSHOT_FORMAT) throw new Error(`${path} is not a tools/list snapshot (expected format "${SNAPSHOT_FORMAT}")`);
  return parsed;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Paths where two JSON values differ, such as `description` or
 * `inputSchema.properties.limit.maximum`. An array that differs is reported at
 * its own path, not per element.
 */
export function changedPaths(before, after, prefix = "") {
  if (isObject(before) && isObject(after)) {
    const paths = [];
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      const path = prefix ? `${prefix}.${key}` : key;
      if (!(key in before)) paths.push(`${path} (added)`);
      else if (!(key in after)) paths.push(`${path} (removed)`);
      else paths.push(...changedPaths(before[key], after[key], path));
    }
    return paths;
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [prefix || "(whole value)"];
}

function toolsByName(tools, where) {
  const map = new Map();
  for (const tool of tools ?? []) {
    if (map.has(tool.name)) throw new Error(`${where} lists the tool "${tool.name}" twice`);
    map.set(tool.name, tool);
  }
  return map;
}

/**
 * Compares the committed snapshot (expected) with one built from the code
 * (actual). Returns one line per difference; empty when they match.
 */
export function diffSnapshots(expected, actual) {
  const lines = [];
  if (expected?.format !== actual?.format) lines.push(`format: "${expected?.format}" -> "${actual?.format}"`);
  const profiles = [...new Set([...Object.keys(expected?.profiles ?? {}), ...Object.keys(actual?.profiles ?? {})])];
  for (const name of profiles) {
    const before = expected?.profiles?.[name];
    const after = actual?.profiles?.[name];
    if (!before) { lines.push(`${name}: profile added`); continue; }
    if (!after) { lines.push(`${name}: profile removed`); continue; }
    if (before.instructions !== after.instructions) lines.push(`${name}: server instructions changed`);
    const beforeTools = toolsByName(before.tools, `the snapshot's ${name} profile`);
    const afterTools = toolsByName(after.tools, `the code's ${name} profile`);
    for (const toolName of afterTools.keys()) if (!beforeTools.has(toolName)) lines.push(`${name}: tool added: ${toolName}`);
    for (const toolName of beforeTools.keys()) if (!afterTools.has(toolName)) lines.push(`${name}: tool removed: ${toolName}`);
    for (const [toolName, tool] of afterTools) {
      const old = beforeTools.get(toolName);
      if (!old) continue;
      const paths = changedPaths(old, tool);
      if (paths.length) lines.push(`${name}: ${toolName} changed: ${paths.join(", ")}`);
    }
    const kept = (map, other) => [...map.keys()].filter((toolName) => other.has(toolName));
    if (kept(beforeTools, afterTools).join("\n") !== kept(afterTools, beforeTools).join("\n")) lines.push(`${name}: tool order changed`);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (key === "instructions" || key === "tools") continue;
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) lines.push(`${name}: ${key} changed`);
    }
  }
  return lines;
}

/** The failure message: the differences and the command that updates the file. */
export function describeDifferences(lines) {
  return [
    "The tools/list snapshot (evals/catalog/snapshot.json) does not match the code:",
    ...lines.map((line) => `  - ${line}`),
    `If the change is intended, run \`${UPDATE_COMMAND}\` and commit the updated snapshot in the same pull request.`,
  ].join("\n");
}

async function main() {
  const snapshot = await buildSnapshot();
  writeFileSync(SNAPSHOT_PATH, serializeSnapshot(snapshot));
  const counts = PROFILE_NAMES.map((name) => `${name} ${snapshot.profiles[name].tools.length}`).join(", ");
  console.log(`tools/list snapshot: wrote ${SNAPSHOT_PATH} (tools: ${counts})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
