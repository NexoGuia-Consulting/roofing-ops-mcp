import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { hasSpanish } from "./support/english.js";

/**
 * Everything in this repository is written in English: code, comments, tests, scripts,
 * configuration, workflows and every Markdown file. This test fails on Spanish text in any of
 * them. Fix the text; do not add exceptions to make a change pass.
 */

const ROOT = join(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".wrangler", "coverage"]);
/** Hidden folders that are part of the repository; every other hidden folder is local tool state. */
const HIDDEN_DIRS = new Set([".github"]);
/** The shared word list is Spanish on purpose. */
const SKIP_PATHS = [`tests${sep}support${sep}english.ts`];
const EXTENSIONS = /\.(md|ts|mts|mjs|js|sh|sql|toml|ya?ml|json|jsonc|txt|html|css)$/;
/** Files without one of the extensions above that are still checked. */
const EXTRA_FILES = new Set([".env.example", ".gitignore", "LICENSE"]);
const SKIP_FILES = new Set(["pnpm-lock.yaml", "package-lock.json"]);

function files(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(ROOT, path);
    if (SKIP_PATHS.some((skip) => rel === skip || rel.startsWith(skip + sep))) continue;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && (!entry.name.startsWith(".") || HIDDEN_DIRS.has(entry.name))) found.push(...files(path));
    } else if ((EXTENSIONS.test(entry.name) || EXTRA_FILES.has(entry.name)) && !SKIP_FILES.has(entry.name)) {
      found.push(path);
    }
  }
  return found;
}

describe("English only", () => {
  it("checks the hidden folders and extensionless files it is meant to", () => {
    const checked = files(ROOT).map((path) => relative(ROOT, path));
    expect(checked.some((path) => path.startsWith(`.github${sep}`))).toBe(true);
    expect(checked).toContain(".gitignore");
    expect(checked).toContain(".env.example");
    expect(checked).toContain("wrangler.jsonc");
    // The demo's data and texts are code too.
    expect(checked.some((path) => path.startsWith(`src${sep}demo${sep}`))).toBe(true);
  });

  it("has no Spanish text in the repository", () => {
    const hits: string[] = [];
    for (const path of files(ROOT)) {
      readFileSync(path, "utf8").split("\n").forEach((line, index) => {
        if (hasSpanish(line)) {
          hits.push(`${relative(ROOT, path)}:${index + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }
    expect(hits, "Everything in this repository is written in English").toEqual([]);
  });
});
