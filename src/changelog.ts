import { TOOL_NAME_IN_TEXT } from "./mcp/permissions.js";

/**
 * Dated, one-sentence changes that assistants see in ops_connection_info
 * (`whats_new`). Newest first. English only; no customer data.
 */
export interface ChangelogEntry { date: string; change: string }

export const CHANGELOG: readonly ChangelogEntry[] = [
  { date: "2026-12-16", change: "First public version of roofing-ops-mcp: JobNimbus and Podium tools with draft-and-confirm writes." },
];

/**
 * Tools that no longer exist, mapped to what to use instead (alternatives
 * separated by "; "). Add an entry when a release removes or renames a tool,
 * so assistants that remember the old name find its replacement in
 * ops_connection_info; drop it once no client can still know the old name.
 */
export const REMOVED_TOOLS: Readonly<Record<string, string>> = Object.freeze({});

const NO_REPLACEMENT_HERE = "no replacement on this connection (the replacement tools are not part of its profile)";

/**
 * removed_tools as one connection should see it: each replacement is a list of
 * alternatives separated by "; ", and an alternative naming a tool this
 * connection does not have is left out.
 */
export function removedToolsFor(availableTools: readonly string[], removed: Readonly<Record<string, string>> = REMOVED_TOOLS): Record<string, string> {
  const available = new Set(availableTools);
  return Object.fromEntries(Object.entries(removed).map(([name, replacement]) => {
    const usable = replacement.split("; ").filter((option) =>
      (option.match(TOOL_NAME_IN_TEXT) ?? []).every((tool) => available.has(tool)));
    return [name, usable.length ? usable.join("; ") : NO_REPLACEMENT_HERE];
  }));
}

export const WHATS_NEW_LIMIT = 10;

/** The newest entries, at most `limit` (default ten). */
export function whatsNew(limit = WHATS_NEW_LIMIT, entries: readonly ChangelogEntry[] = CHANGELOG): ChangelogEntry[] {
  return entries.slice(0, Math.max(0, limit)).map((e) => ({ date: e.date, change: e.change }));
}

/** Server name; kept equal to package.json "name" (a test checks it). */
export const SERVER_NAME = "roofing-ops-mcp";

/** Server version; kept equal to package.json "version" (a test checks it). */
export const SERVER_VERSION = "0.1.0";
