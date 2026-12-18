import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, parseBuildCommit, type AppConfig } from "../src/config.js";
import { CHANGELOG, REMOVED_TOOLS, SERVER_NAME, SERVER_VERSION, whatsNew } from "../src/changelog.js";
import { buildReference, REFERENCE_LIST_MAX } from "../src/jobnimbus/reference.js";
import { OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { BUSINESS_RULES, ESTIMATE_FOLLOWUP_DAYS, statusCategory } from "../src/business/rules.js";
import { handleMcpRequest } from "../src/remote/mcp-handler.js";
import { createServer } from "../src/server.js";
import { SETTINGS } from "./support/settings-fixture.js";

// Invented account data only.
const REFERENCE_SETTINGS = {
  ...SETTINGS,
  workflows: [
    {
      id: 5, object_type: "job", name: "Sales", is_active: true,
      status: [
        { id: 53, name: "Paid in Full", order: 3, is_active: true },
        { id: 51, name: "Lead", order: 1, is_active: true },
        { id: 52, name: "Lost - Price", order: 2, is_active: true },
        { id: 54, name: "Archived", order: 4, is_active: false },
      ],
    },
    ...SETTINGS.workflows,
  ],
  sources: [
    { SourceId: 1, SourceName: "Referral", IsActive: true },
    { SourceId: 2, SourceName: "Door Knocking", IsActive: true },
    { SourceId: 3, SourceName: "Old Mailer", IsActive: false },
  ],
};

const USERS = {
  date_updated: 1,
  users: [
    { id: "u-1", first_name: "Alex", last_name: "Sample", is_active: true, email: "alex@example.invalid", phone: "555-0100", mobile_phone: "555-0101" },
    { id: "u-2", first_name: "Former", last_name: "Worker", is_active: false, email: "former@example.invalid" },
    { id: "u-3", first_name: "Blair", last_name: null, is_active: true },
  ],
};

function provider(options: { settingsStatus?: number; usersStatus?: number } = {}) {
  const paths: string[] = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api1/", "");
    paths.push(`${init?.method ?? "GET"} ${path}`);
    if (path === "account/settings") return options.settingsStatus ? new Response("{}", { status: options.settingsStatus }) : new Response(JSON.stringify(REFERENCE_SETTINGS));
    if (path === "account/users") return options.usersStatus ? new Response("{}", { status: options.usersStatus }) : new Response(JSON.stringify(USERS));
    throw new Error(`Unexpected ${path}`);
  });
  return { fetchMock, paths };
}

const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "reference-test-secret" });
const opsConfig: AppConfig = { ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] };

const closeables: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });

async function connect(fetchMock: typeof fetch, cfg: AppConfig = config) {
  const server = createServer(cfg, fetchMock);
  const client = new Client({ name: "reference-test", version: "1.0.0" });
  closeables.push(client, server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, text, body: result.isError ? null : JSON.parse(text) };
}

describe("status categories from the business profile", () => {
  it.each([
    ["Lost", "lost"], ["Lost - Price", "lost"], ["lost: went with another roofer", "lost"], ["Do Not Contact", "lost"], ["do-not-contact", "lost"],
    ["Paid in Full", "closed_won"], ["PAID IN FULL", "closed_won"], ["Review Requested", "closed_won"], ["Plan Renewed", "closed_won"],
    ["Closed", "closed"], ["Archived", "closed"], ["Cancelled", "closed"], ["No Work Needed", "closed"],
    ["Work Needed", "open"], ["Lead", "open"], ["Estimate Sent", "open"], ["3rd Visit Complete", "open"], ["Closed Won Pending", "open"],
  ])("%s → %s", (name, category) => {
    expect(statusCategory(name)).toBe(category);
  });

  it("states the 7-day estimate follow-up rule", () => {
    expect(ESTIMATE_FOLLOWUP_DAYS).toBe(7);
    expect(BUSINESS_RULES.join(" ")).toContain("7 or more days ago");
  });
});

describe("ops_reference", () => {
  it("returns workflows in order with categories, task types, lead sources, active users and rules", async () => {
    const { fetchMock } = provider();
    const { body, isError } = await call(await connect(fetchMock), "ops_reference");
    expect(isError).toBe(false);
    expect(body).toMatchObject({ section: "all", complete: true, incomplete: false, warnings: [], office_time_zone: "America/New_York" });
    expect(body.as_of).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(body.as_of_local).toMatch(/ E[SD]T$/);
    const sales = body.job_workflows.find((w: { name: string }) => w.name === "Sales");
    expect(sales.statuses).toEqual([
      { name: "Lead", order: 1, is_active: true, category: "open" },
      { name: "Lost - Price", order: 2, is_active: true, category: "lost" },
      { name: "Paid in Full", order: 3, is_active: true, category: "closed_won" },
      { name: "Archived", order: 4, is_active: false, category: "closed" },
    ]);
    expect(body.job_workflows.map((w: { name: string }) => w.name)).toEqual(["Sales", "Retail", "Insurance", "Service", "Service Plan", "Storm Response"]);
    expect(body.contact_workflows).toEqual([
      { name: "Customer", is_active: true, statuses: [{ name: "Active", order: 1, is_active: true }, { name: "Inactive", order: 2, is_active: true }] },
      { name: "Commercial", is_active: true, statuses: [{ name: "Active", order: 1, is_active: true }] },
      { name: "Vendor", is_active: true, statuses: [{ name: "Active", order: 1, is_active: true }] },
    ]);
    expect(body.task_types).toContainEqual({ name: "Legacy Task", is_active: false });
    expect(body.task_types).toContainEqual({ name: "Task", is_active: true });
    expect(body.lead_sources).toEqual(["Referral", "Door Knocking"]);
    expect(body.users).toEqual([{ id: "u-1", name: "Alex Sample" }, { id: "u-3", name: "Blair" }]);
    expect(body.rules).toEqual([...BUSINESS_RULES]);
  });

  it("never returns user emails or phones", async () => {
    const { text } = await call(await connect(provider().fetchMock), "ops_reference", { section: "users" });
    expect(text).not.toMatch(/@|555-|email|phone/i);
  });

  it("returns one section and reads only what it needs", async () => {
    const { fetchMock, paths } = provider();
    const client = await connect(fetchMock);
    const users = await call(client, "ops_reference", { section: "users" });
    expect(Object.keys(users.body)).toContain("users");
    expect(users.body.job_workflows).toBeUndefined();
    expect(paths).toEqual(["GET account/users"]);
    const rules = await call(client, "ops_reference", { section: "rules" });
    expect(rules.body.rules.length).toBeGreaterThan(0);
    expect(paths).toEqual(["GET account/users"]);
    const types = await call(client, "ops_reference", { section: "task_types" });
    expect(types.body.users).toBeUndefined();
    expect(paths).toEqual(["GET account/users", "GET account/settings"]);
  });

  it("reuses the cached settings read", async () => {
    const { fetchMock, paths } = provider();
    const client = await connect(fetchMock);
    await call(client, "ops_reference");
    await call(client, "ops_reference");
    expect(paths.filter((p) => p === "GET account/settings")).toHaveLength(1);
  });

  it("marks unreadable sections null and incomplete instead of empty", async () => {
    const { body, isError } = await call(await connect(provider({ settingsStatus: 500 }).fetchMock), "ops_reference");
    expect(isError).toBe(false);
    expect(body).toMatchObject({ complete: false, incomplete: true, job_workflows: null, contact_workflows: null, task_types: null, lead_sources: null });
    expect(body.users).toHaveLength(2);
    expect(body.warnings.join(" ")).toContain("account settings could not be read");
  });

  it("returns an error when nothing could be read, or the requested section failed", async () => {
    const all = await call(await connect(provider({ settingsStatus: 500, usersStatus: 500 }).fetchMock), "ops_reference");
    expect(all.isError).toBe(true);
    expect(all.text).toContain("could not be built");
    const one = await call(await connect(provider({ usersStatus: 500 }).fetchMock), "ops_reference", { section: "users" });
    expect(one.isError).toBe(true);
  });

  it("reports a missing lead source list as a warning, not an empty list", async () => {
    const { sources: _drop, ...noSources } = REFERENCE_SETTINGS;
    void _drop;
    const result = await buildReference({}, async () => noSources, async () => USERS) as Record<string, unknown> & { incomplete: boolean; warnings: string[] };
    expect(result.lead_sources).toBeNull();
    expect(result.incomplete).toBe(true);
    expect(result.warnings.join(" ")).toContain("lead sources");
  });

  it("caps long lists with a warning", async () => {
    const many = { users: Array.from({ length: REFERENCE_LIST_MAX + 5 }, (_, i) => ({ id: `u${i}`, first_name: "User", last_name: String(i), is_active: true })) };
    const result = await buildReference({ section: "users" }, async () => REFERENCE_SETTINGS, async () => many) as Record<string, unknown> & { warnings: string[] };
    expect(result.users).toHaveLength(REFERENCE_LIST_MAX);
    expect(result.warnings[0]).toContain(`first ${REFERENCE_LIST_MAX}`);
  });

  it("rejects an unknown section", async () => {
    const result = await call(await connect(provider().fetchMock), "ops_reference", { section: "invoices" });
    expect(result.isError).toBe(true);
  });

  it("is a read-only tool in every profile and is named in the instructions", async () => {
    for (const cfg of [config, opsConfig]) {
      const client = await connect(provider().fetchMock, cfg);
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "ops_reference")!;
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description!.length).toBeLessThanOrEqual(1024);
      expect(client.getInstructions()).toContain("Call ops_reference once to learn workflow, status and task-type names.");
    }
    const ops = await connect(provider().fetchMock, opsConfig);
    const status = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_update_job_status")!;
    expect(status.description).toContain("ops_reference");
    expect(status.description!.length).toBeLessThanOrEqual(1024);
  });
});

describe("ops_connection_info version, whats_new and removed_tools", () => {
  it("reports build_commit unknown by default, the changelog and the removed_tools map", async () => {
    const { body } = await call(await connect(provider().fetchMock), "ops_connection_info");
    expect(body.version).toBe(SERVER_VERSION);
    expect(body.build_commit).toBe("unknown");
    expect(body.whats_new.length).toBeLessThanOrEqual(10);
    expect(body.whats_new[0]).toEqual(CHANGELOG[0]);
    expect(Object.keys(body.removed_tools)).toEqual(Object.keys(REMOVED_TOOLS));
  });

  it("reports the build commit from BUILD_COMMIT", async () => {
    const cfg = { ...config, ...{ buildCommit: loadConfig({ JOBNIMBUS_API_KEY: "x", BUILD_COMMIT: "ABC1234" }).buildCommit } };
    const { body } = await call(await connect(provider().fetchMock, cfg), "ops_connection_info");
    expect(body.build_commit).toBe("abc1234");
  });

  it("passes BUILD_COMMIT through on the remote server", async () => {
    const request = new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ops_connection_info", arguments: {} } }),
    });
    const response = await handleMcpRequest(request, { JOBNIMBUS_API_KEY: "k", USER_ROLES: JSON.stringify({ "reader@summit-roofing.example": "readonly" }), BUILD_COMMIT: "1a2b3c4", AUDIT_DB: { prepare: () => ({ bind: () => ({ run: async () => ({}), first: async () => null }) }) } }, "reader@summit-roofing.example", vi.fn());
    const text = JSON.stringify(await response.json());
    expect(text).toContain("1a2b3c4");
  });

  it("accepts only a git hash as the build commit", () => {
    expect(parseBuildCommit(undefined)).toBe("unknown");
    expect(parseBuildCommit("")).toBe("unknown");
    expect(parseBuildCommit("not a sha")).toBe("unknown");
    expect(parseBuildCommit("abc12")).toBe("unknown");
    expect(parseBuildCommit(" 0123abc ")).toBe("0123abc");
    expect(parseBuildCommit("a".repeat(40))).toBe("a".repeat(40));
  });

  it("caps whats_new at ten entries", () => {
    const entries = Array.from({ length: 15 }, (_, i) => ({ date: "2026-11-12", change: `Change ${i}.` }));
    expect(whatsNew(undefined, entries)).toHaveLength(10);
    expect(whatsNew(3, entries).map((e) => e.change)).toEqual(["Change 0.", "Change 1.", "Change 2."]);
  });

  it("keeps the changelog dated, newest first and short", () => {
    expect(CHANGELOG.length).toBeGreaterThan(0);
    for (const entry of CHANGELOG) {
      expect(entry.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(entry.change.length).toBeLessThanOrEqual(240);
      expect(entry.change).toMatch(/\.$/);
    }
    const dates = CHANGELOG.map((e) => e.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("keeps the server version equal to package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it("keeps the server name equal to package.json and reports it", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name: string };
    expect(SERVER_NAME).toBe(pkg.name);
    const { body } = await call(await connect(provider().fetchMock), "ops_connection_info");
    expect(body.server).toBe(SERVER_NAME);
  });
});
