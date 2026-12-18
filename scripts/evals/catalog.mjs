// Dumps the catalog a client sees: the `tools/list` answer and the server
// instructions (from `initialize`) for the three catalogs the evaluations measure:
// readonly, ops, and ops with Podium (the remote server once Podium is
// connected, with the default scopes). Built from the code: JobNimbus gets a
// fake key and a fetch that refuses
// every call, and Podium is a client whose token store and fetch are never
// used (listing tools makes no API call). No network, no credentials, no
// customer data.
//
// Run from the repository root (tsx loads the TypeScript source):
//   pnpm eval:catalog                       writes evals/.local/catalog-<commit>.json
//   pnpm eval:catalog -- --out <file>       writes that file instead
//
// File format (evals/README.md, "Catalog file"):
//   { format, commit, generated_at, profiles: { readonly, ops, "ops-podium" } }
// where each profile is { instructions, tools } and `tools` is the
// `tools/list` result's `tools` array exactly as the server sends it.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CATALOG_FORMAT = "ops-eval-catalog/1";
export const PROFILE_NAMES = ["readonly", "ops", "ops-podium"];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const refuseFetch = async () => {
  throw new Error("eval catalog: no network");
};

/**
 * Builds one profile's catalog from the code. Imports the TypeScript source,
 * so it runs under tsx or vitest, not plain node.
 * @param {string} profile one of PROFILE_NAMES
 * @returns {Promise<CatalogProfile>}
 */
export async function buildProfileCatalog(profile) {
  if (!PROFILE_NAMES.includes(profile)) throw new Error(`Unknown profile "${profile}"; use one of ${PROFILE_NAMES.join(", ")}`);
  const { WebStandardStreamableHTTPServerTransport } = await import("@modelcontextprotocol/server");
  const { loadConfig } = await import("../../src/config.ts");
  const { createServer } = await import("../../src/server.ts");
  const { PodiumClient } = await import("../../src/podium/client.ts");
  const { DEFAULT_PODIUM_SCOPES } = await import("../../src/remote/podium-routes.ts");

  const config = loadConfig({ JOBNIMBUS_API_KEY: "eval-fake-key-never-sent", OPS_MCP_PROFILE: profile === "readonly" ? "readonly" : "ops" });
  config.transport = "streamable-http";
  const podium = () => {
    if (profile !== "ops-podium") return undefined;
    const unused = () => {
      throw new Error("eval catalog: Podium is not called while listing tools");
    };
    return new PodiumClient({
      tokens: { accessToken: unused },
      store: { load: unused },
      fetchImplementation: refuseFetch,
      timeoutMs: 10_000,
      maxResponseBytes: 1_048_576,
      scopes: DEFAULT_PODIUM_SCOPES.split(/\s+/),
    });
  };

  /** One HTTP request on a new server, as the Worker serves it. */
  async function serve(message) {
    const server = createServer(config, refuseFetch, undefined, podium());
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(new Request("https://eval.invalid/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify(message),
      }));
      const text = await response.text();
      if (!response.ok) throw new Error(`eval catalog: ${message.method} answered HTTP ${response.status}`);
      const body = JSON.parse(text);
      if (body.error) throw new Error(`eval catalog: ${message.method} failed: ${body.error.message}`);
      return body.result;
    } finally {
      await server.close();
    }
  }

  const initialized = await serve({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ops-eval-catalog", version: "1.0.0" } },
  });
  const listed = await serve({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  if (listed.nextCursor) throw new Error("eval catalog: tools/list is paginated; the dump expects one page");
  return { instructions: initialized.instructions ?? "", tools: listed.tools };
}

/** The short commit of the working tree, or "unknown" outside git. */
export function currentCommit(cwd = ROOT) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/**
 * @typedef {{ instructions: string, tools: Array<Record<string, any>> }} CatalogProfile
 * @typedef {{ format: string, commit: string, generated_at: string, profiles: Record<string, CatalogProfile> }} Catalog
 */

/**
 * All three profiles in the catalog file format.
 * @returns {Promise<Catalog>}
 */
export async function buildCatalog({ commit = currentCommit(), now = new Date() } = {}) {
  /** @type {Record<string, CatalogProfile>} */
  const profiles = {};
  for (const profile of PROFILE_NAMES) profiles[profile] = await buildProfileCatalog(profile);
  return { format: CATALOG_FORMAT, commit, generated_at: now.toISOString(), profiles };
}

/**
 * Whether a call counts as a write in an evaluation: every tool that is not read-only, and the message
 * preview, which is read-only outside this server but puts a customer text with a Send button in front of the user.
 */
export const countsAsWrite = (tool) => tool.annotations?.readOnlyHint !== true || tool.name === "podium_preview_message";

/** Whether the model is given this tool: one whose only visibility is "app" is called by a card, and Claude Code lists it to nobody. */
export const modelSees = (tool) => {
  const visibility = tool._meta?.ui?.visibility;
  return !Array.isArray(visibility) || visibility.includes("model");
};

/**
 * Reads one profile out of a parsed catalog file, with the tools the model is
 * given: app-only tools stay in the file but are not returned.
 * @param {any} catalog
 * @param {string} profile
 * @returns {CatalogProfile}
 */
export function profileOf(catalog, profile) {
  if (catalog?.format !== CATALOG_FORMAT) throw new Error(`Not a catalog file (expected format "${CATALOG_FORMAT}")`);
  const found = catalog.profiles?.[profile];
  if (!found || !Array.isArray(found.tools)) {
    throw new Error(`The catalog has no profile "${profile}"; it has ${Object.keys(catalog.profiles ?? {}).join(", ") || "none"}`);
  }
  return { ...found, tools: found.tools.filter(modelSees) };
}

async function main(argv) {
  const outIndex = argv.indexOf("--out");
  const catalog = await buildCatalog();
  const out = outIndex >= 0 && argv[outIndex + 1]
    ? resolve(argv[outIndex + 1])
    : join(ROOT, "evals", ".local", `catalog-${catalog.commit}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(catalog, null, 2)}\n`);
  const counts = PROFILE_NAMES.map((name) => `${name} ${catalog.profiles[name].tools.length}`).join(", ");
  console.log(`eval catalog: wrote ${out} (commit ${catalog.commit}; tools: ${counts})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
