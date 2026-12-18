import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import { CHANGELOG, REMOVED_TOOLS, removedToolsFor } from "../src/changelog.js";
import type { JobNimbusClient } from "../src/jobnimbus/client.js";
import {
  FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS, TOOL_NAME_IN_TEXT, resolvePermissions,
} from "../src/mcp/permissions.js";
import { registerTools } from "../src/mcp/register-tools.js";
import type { PodiumClient } from "../src/podium/client.js";
import { createServer } from "../src/server.js";
import * as smoke from "../scripts/smoke-tools.mjs";

/**
 * An injected removed_tools map: production has none (REMOVED_TOOLS is {}),
 * so the mechanism is tested with names that never existed.
 */
const SYNTHETIC_REMOVED: Readonly<Record<string, string>> = {
  jobnimbus_old_search: "jobnimbus_search_jobs for one job by address, name or number; ops_customer_360 for one customer by phone or email",
  jobnimbus_old_estimates: "jobnimbus_list_finance_records with kind=estimates",
  podium_old_reviews: "the Podium app for reviews (this server does not read them)",
};
const ALL_TOOLS = [...new Set([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS])];
const mentions = (text: string, name: string) => new RegExp(`\\b${name}\\b`).test(text);

const config: AppConfig = {
  jobNimbusApiKey: "removed-tools-test-key-never-returned",
  jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
  requestTimeoutMs: 1_000,
  maxResponseBytes: 16_384,
  maxPageSize: 100,
  permissionProfile: "ops",
  allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS],
  allowlistOverride: false,
};

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });

async function connect(fetchMock: typeof fetch, cfg: AppConfig = config) {
  const server = createServer(cfg, fetchMock);
  const client = new Client({ name: "removed-tools-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

/**
 * Every tool's title, description and input schema exactly as a client receives
 * them in tools/list (field descriptions included), with all Podium scopes. No API calls.
 */
async function advertisedText(): Promise<Map<string, string>> {
  const server = new McpServer({ name: "removed-tools-text", version: "1.0.0" });
  registerTools(server, {} as JobNimbusClient, { ...config, allowedTools: ALL_TOOLS, allowlistOverride: true }, { hasScope: () => true } as unknown as PodiumClient);
  const client = new Client({ name: "removed-tools-text", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const tools = (await client.listTools()).tools;
  await client.close();
  return new Map(tools.map((tool) => [tool.name, JSON.stringify(tool)]));
}

describe("removed tools", () => {
  it("has no removed tool in production, and ops_connection_info says so", async () => {
    expect(REMOVED_TOOLS).toEqual({});
    expect(Object.isFrozen(REMOVED_TOOLS)).toBe(true);
    const client = await connect(vi.fn<typeof fetch>());
    const body = JSON.parse(((await client.callTool({ name: "ops_connection_info", arguments: {} })).content as { text: string }[])[0]!.text);
    expect(body.removed_tools).toEqual({});
    expect(body.whats_new).toEqual(CHANGELOG.slice(0, 10));
    // SDK v2: a tool outside the connection's list is a JSON-RPC error (-32602), not an isError result.
    await expect(client.callTool({ name: "jobnimbus_old_search", arguments: {} })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("jobnimbus_old_search") });
    await client.close();
  });

  it("offers, from an injected map, only replacements the connection has", () => {
    const named = (text: string) => text.match(TOOL_NAME_IN_TEXT) ?? [];
    const known = new Set<string>(ALL_TOOLS);
    for (const [name, replacement] of Object.entries(SYNTHETIC_REMOVED)) {
      expect(known.has(name), name).toBe(false);
      for (const tool of named(replacement)) expect(known.has(tool), `${name} → ${tool}`).toBe(true);
    }
    const readonlyTools = [...READONLY_TOOLS] as string[];
    const forReadonly = removedToolsFor(readonlyTools, SYNTHETIC_REMOVED);
    expect(Object.keys(forReadonly)).toEqual(Object.keys(SYNTHETIC_REMOVED));
    for (const replacement of Object.values(forReadonly)) for (const tool of named(replacement)) expect(readonlyTools).toContain(tool);
    // Without Podium the customer lookup is left out; without finance the only alternative is.
    expect(forReadonly.jobnimbus_old_search).toBe("jobnimbus_search_jobs for one job by address, name or number");
    expect(forReadonly.jobnimbus_old_estimates).toContain("no replacement on this connection");
    // An alternative that names no tool (the Podium app) is always offered.
    expect(forReadonly.podium_old_reviews).toBe(SYNTHETIC_REMOVED.podium_old_reviews);
    expect(removedToolsFor(config.allowedTools, SYNTHETIC_REMOVED).jobnimbus_old_estimates).toBe("jobnimbus_list_finance_records with kind=estimates");
    expect(removedToolsFor(ALL_TOOLS, SYNTHETIC_REMOVED)).toEqual(SYNTHETIC_REMOVED);
    expect(removedToolsFor(ALL_TOOLS)).toEqual({});
  });

  it("registers no unknown name in any profile and rejects one in an allowlist", () => {
    for (const profile of ["readonly", "ops", "admin"]) {
      const tools = resolvePermissions({ OPS_MCP_PROFILE: profile }).allowedTools as readonly string[];
      for (const name of Object.keys(SYNTHETIC_REMOVED)) expect(tools).not.toContain(name);
    }
    expect(() => resolvePermissions({ OPS_MCP_PROFILE: "ops", OPS_MCP_ALLOWED_TOOLS: "jobnimbus_old_search" })).toThrow(/unknown tool/);
  });

  it("has counts of 16 readonly and 34 ops tools without Podium", () => {
    expect(resolvePermissions({ OPS_MCP_PROFILE: "readonly" }).allowedTools).toHaveLength(16);
    expect([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS]).toHaveLength(34);
  });

  it("names no tool of REMOVED_TOOLS in any description, input schema or server instructions", async () => {
    const removed = Object.keys(REMOVED_TOOLS);
    const advertised = await advertisedText();
    expect([...advertised.keys()].sort()).toEqual([...ALL_TOOLS].sort());
    // The text really carries field descriptions, so the check below is not empty once REMOVED_TOOLS has entries.
    expect(advertised.get("jobnimbus_get_finance_record")).toContain("Exact record jnid from jobnimbus_list_finance_records");
    expect(advertised.get("jobnimbus_list_finance_records")).toContain("Record kind:");
    for (const [tool, text] of advertised) {
      for (const name of removed) expect(mentions(text, name), `${tool} mentions ${name}`).toBe(false);
    }
    const fetchMock = vi.fn<typeof fetch>();
    for (const cfg of [config, { ...config, permissionProfile: "readonly" as const, allowedTools: [...READONLY_TOOLS] }]) {
      const client = await connect(fetchMock, cfg);
      const instructions = client.getInstructions() ?? "";
      for (const name of removed) expect(mentions(instructions, name), name).toBe(false);
      // The instructions point to removed_tools instead of naming replacements.
      expect(instructions).toContain("removed_tools");
      await client.close();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the Podium client in scope: no reviews, invoices, feedback, campaigns or appointments are read", () => {
    const source = readFileSync(resolve(import.meta.dirname, "..", "src", "podium", "client.ts"), "utf8");
    expect(source).not.toMatch(/"GET", [`"]\/(?:reviews|invoices|feedback|campaigns|appointments)/);
    // No query string carries a list.
    const queryType = source.match(/^type Query = .*$/m)?.[0];
    expect(queryType).toBeDefined();
    expect(queryType).not.toContain("[]");
    expect(source).not.toMatch(/Array\.isArray\(value\)\) for/);
  });

  it("keeps the tool lists in scripts/ equal to the profiles", () => {
    const sorted = (names: readonly string[]) => [...names].sort();
    expect(sorted(smoke.readonlyTools)).toEqual(sorted(READONLY_TOOLS));
    expect(sorted(smoke.opsWriteTools)).toEqual(sorted(OPS_WRITE_TOOLS));
    expect(sorted(smoke.financeReadTools)).toEqual(sorted(FINANCE_READ_TOOLS));
    // The demo has the default Podium scopes, which do not include appointments.
    expect(sorted(smoke.podiumTools)).toEqual(sorted([...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS].filter((name) => name !== "podium_create_appointment")));
  });
});

describe("jobnimbus_list_finance_records and jobnimbus_get_finance_record", () => {
  const paths = {
    estimates: "/api1/v2/estimates",
    invoices: "/api1/v2/invoices",
    payments: "/api1/payments",
    budgets: "/api1/budgets",
    material_orders: "/api1/v2/materialorders",
    work_orders: "/api1/v2/workorders",
  } as const;

  it.each(Object.entries(paths))("lists kind=%s from %s with the job filter, and echoes the kind", async (kind, path) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ count: 1, results: [{ jnid: "rec1", is_active: true, related: [{ id: "job1", type: "job" }], total: 10 }] }));
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_list_finance_records", arguments: { kind, job_id: "job1", limit: 5 } });
    await client.close();
    expect(result.isError).toBeFalsy();
    const body = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(body).toMatchObject({ kind, job_id: "job1", returned: 1, limit: 5, incomplete: false });
    const urls = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    for (const call of fetchMock.mock.calls) expect(call[1]?.method).toBe("GET");
    const main = urls.find((url) => url.pathname === path)!;
    expect(main).toBeDefined();
    const must = JSON.parse(main.searchParams.get("filter")!).must;
    expect(must).toContainEqual({ term: { is_active: true } });
    expect(main.searchParams.get("size")).toBe("5");
    if (kind === "payments") {
      // Payments are matched through the job's invoices: one invoice lookup, then both ids.
      expect(urls.filter((url) => url.pathname === paths.invoices)).toHaveLength(1);
      expect(must).toContainEqual({ terms: { "related.id": ["job1", "rec1"] } });
      expect(body).toMatchObject({ matched_via_invoice_ids: ["rec1"], invoice_lookup_incomplete: false });
    } else {
      expect(urls).toHaveLength(1);
      expect(must).toContainEqual({ term: { "related.id": "job1" } });
    }
  });

  it.each(Object.entries(paths))("passes from and include_inactive through for kind=%s and re-checks the job link locally", async (kind, path) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => new URL(String(input)).pathname === path
      ? json({ count: 40, results: [
        { jnid: "rec1", is_active: false, related: [{ id: "job1", type: "job" }] },
        { jnid: "rec2", is_active: true, related: [{ id: "other", type: "job" }] },
      ] })
      : json({ count: 0, results: [] }));
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_list_finance_records", arguments: { kind, job_id: "job1", limit: 2, from: 10, include_inactive: true } });
    await client.close();
    expect(result.isError).toBeFalsy();
    const body = JSON.parse((result.content as { text: string }[])[0]!.text);
    // JobNimbus ignored the job filter for rec2: dropped locally, and the answer says so.
    expect(body).toMatchObject({ kind, include_inactive: true, from: 10, limit: 2, returned: 1, dropped_out_of_scope: 1, total_matches: null, next_from: 12, incomplete: true });
    expect(body.results.map((row: { jnid: string }) => row.jnid)).toEqual(["rec1"]);
    const main = fetchMock.mock.calls.map(([url]) => new URL(String(url))).filter((url) => url.pathname === path).at(-1)!;
    expect(main.searchParams.get("from")).toBe("10");
    expect(main.searchParams.get("filter")).not.toContain("is_active");
  });

  it("drops an inactive record unless include_inactive is set", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ count: 2, results: [{ jnid: "rec1", is_active: true }, { jnid: "rec2", is_active: false }] }));
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_list_finance_records", arguments: { kind: "estimates" } });
    await client.close();
    const body = JSON.parse((result.content as { text: string }[])[0]!.text);
    expect(body).toMatchObject({ returned: 1, dropped_out_of_scope: 1, incomplete: true, limit: 10, from: 0, include_inactive: false });
  });

  it.each(Object.entries(paths).filter(([kind]) => kind !== "payments" && kind !== "budgets"))("gets kind=%s from %s/<jnid>", async (kind, path) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => json({ jnid: "rec1", is_active: true, total: 10, items: [] }));
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_get_finance_record", arguments: { kind, jnid: "rec1" } });
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(new URL(String(fetchMock.mock.calls[0]![0])).pathname).toBe(`${path}/rec1`);
    expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toMatchObject({ kind, full_text: false, record: { jnid: "rec1" } });
  });

  it.each(Object.entries(paths).filter(([kind]) => kind !== "payments" && kind !== "budgets"))("passes full_text through for kind=%s", async (kind) => {
    const long = "scope ".repeat(200).trim();
    const record = { jnid: "rec1", is_active: true, items: [{ name: "Roof", description: long, quantity: 1 }] };
    const texts: Record<string, { display_text_truncated: boolean; truncated_hint?: string; record: { items: { description: string }[] } }> = {};
    for (const full_text of [false, true]) {
      const client = await connect(vi.fn<typeof fetch>().mockImplementation(async () => json(record)));
      const result = await client.callTool({ name: "jobnimbus_get_finance_record", arguments: { kind, jnid: "rec1", full_text } });
      await client.close();
      texts[String(full_text)] = JSON.parse((result.content as { text: string }[])[0]!.text);
    }
    expect(texts.false!.display_text_truncated).toBe(true);
    expect(texts.false!.truncated_hint).toContain("full_text=true");
    expect(texts.false!.record.items[0]!.description.length).toBeLessThan(long.length);
    expect(texts.true!.display_text_truncated).toBe(false);
    expect(texts.true!.record.items[0]!.description).toBe(long);
  });

  it("rejects a missing or unknown kind, and payments or budgets on get, before any request", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const client = await connect(fetchMock);
    for (const [name, args] of [
      ["jobnimbus_list_finance_records", {}],
      ["jobnimbus_list_finance_records", { kind: "products" }],
      ["jobnimbus_list_finance_records", { kind: "materialorders" }],
      ["jobnimbus_get_finance_record", { jnid: "rec1" }],
      ["jobnimbus_get_finance_record", { kind: "payments", jnid: "rec1" }],
      ["jobnimbus_get_finance_record", { kind: "budgets", jnid: "rec1" }],
      ["jobnimbus_list_finance_records", { kind: "invoices", extra: true }],
      ["jobnimbus_list_finance_records", { kind: "invoices", full_text: true }],
      ["jobnimbus_get_finance_record", { kind: "invoices", jnid: "rec1", job_id: "job1" }],
      ["jobnimbus_get_finance_record", { kind: "invoices" }],
      ["jobnimbus_get_finance_record", { kind: "invoices", jnid: "../jobs/x" }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    await client.close();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the finance record tools off the readonly profile", async () => {
    const client = await connect(vi.fn<typeof fetch>(), { ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    await client.close();
    expect(names).not.toContain("jobnimbus_list_finance_records");
    expect(names).not.toContain("jobnimbus_get_finance_record");
  });

  it("returns an error, not an empty list, when JobNimbus fails", async () => {
    const client = await connect(vi.fn<typeof fetch>().mockResolvedValue(new Response("private body", { status: 500 })));
    const result = await client.callTool({ name: "jobnimbus_list_finance_records", arguments: { kind: "invoices" } });
    await client.close();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("private body");
  });

  it("returns an error for a failed, mismatched or malformed read on both tools", async () => {
    for (const [name, args, response] of [
      ["jobnimbus_get_finance_record", { kind: "invoices", jnid: "rec1" }, () => new Response("private body", { status: 500 })],
      ["jobnimbus_get_finance_record", { kind: "work_orders", jnid: "rec1" }, () => new Response("private body", { status: 404 })],
      ["jobnimbus_get_finance_record", { kind: "estimates", jnid: "rec1" }, () => json({ jnid: "another", total: 1 })],
      ["jobnimbus_list_finance_records", { kind: "budgets" }, () => json({ unexpected: true })],
      ["jobnimbus_list_finance_records", { kind: "payments" }, () => json({ count: 2, results: [{ jnid: "rec1" }, { jnid: "rec1" }] })],
      ["jobnimbus_list_finance_records", { kind: "material_orders" }, () => new Response("not json", { status: 200 })],
    ] as const) {
      const client = await connect(vi.fn<typeof fetch>().mockImplementation(async () => response()));
      const result = await client.callTool({ name, arguments: args });
      await client.close();
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(result)).not.toContain("private body");
    }
  });
});
