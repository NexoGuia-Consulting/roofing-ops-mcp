import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_API_KEY, JOBNIMBUS_DEFAULT_BASE_URL, loadConfig, parseDemoFlag } from "../src/config.js";
import { createDemoFetch, DemoNetworkRefused, installNetworkTrap, type DemoHandler } from "../src/demo/fetch.js";
import { demoRequested, enterDemoMode } from "../src/demo/index.js";
import { podiumUid } from "../src/demo/podium.js";
import { contactAppUrl, jobAppUrl } from "../src/jobnimbus/job-context.js";
import { READONLY_TOOLS } from "../src/mcp/permissions.js";
import { handleMcpRequest } from "../src/remote/mcp-handler.js";
import { DEMO_START, startDemo, type Json } from "./support/demo-server.js";

/**
 * The demo never touches the network: its fetch answers only the exact hosts
 * and paths the real clients call, a trap replaces the global fetch, and the
 * Worker never imports the demo.
 */

const ROOT = join(__dirname, "..");
const SRC = join(ROOT, "src");

function handlers() {
  const calls: { route: string; url: string; method: string; body: string | undefined; auth: string | null }[] = [];
  const answer = (route: string): DemoHandler => async (url, init) => {
    calls.push({ route, url: url.href, method: init.method, body: init.body, auth: init.headers.get("authorization") });
    return new Response(JSON.stringify({ route }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, jobnimbus: answer("jobnimbus"), files: answer("files"), podium: answer("podium") };
}

describe("demo fetch allowlist", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["another host", "https://example.com/api1/jobs"],
    ["plain http", "http://app.jobnimbus.com/api1/jobs"],
    ["another API version", "https://app.jobnimbus.com/api2/jobs"],
    ["a dot segment that leaves /api1", "https://app.jobnimbus.com/api1/../api2/jobs"],
    ["the API root without a resource", "https://app.jobnimbus.com/api1"],
    ["an explicit port", "https://app.jobnimbus.com:8443/api1/jobs"],
    ["credentials in the URL", "https://user:secret@app.jobnimbus.com/api1/jobs"],
    ["a look-alike host", "https://app.jobnimbus.com.example.com/api1/jobs"],
    ["a trailing-dot host", "https://app.jobnimbus.com./api1/jobs"],
    ["another path on the file host", "https://files.jobnimbus.com/other/file-1.pdf"],
    ["plain http on the file host", "http://files.jobnimbus.com/demo/file-1.pdf"],
    ["the Podium token endpoint", "https://api.podium.com/oauth/token"],
    ["Podium when no Podium handler is given", "https://api.podium.com/v4/locations"],
  ])("refuses %s", async (_label, url) => {
    const { calls, jobnimbus, files } = handlers();
    const demoFetch = createDemoFetch({ jobnimbus, files });
    await expect(demoFetch(url)).rejects.toBeInstanceOf(DemoNetworkRefused);
    await expect(demoFetch(new URL(url))).rejects.toBeInstanceOf(DemoNetworkRefused);
    expect(calls).toEqual([]);
  });

  it("refuses the Podium token endpoint even with a Podium handler", async () => {
    const { calls, jobnimbus, files, podium } = handlers();
    const demoFetch = createDemoFetch({ jobnimbus, files, podium });
    await expect(demoFetch("https://api.podium.com/oauth/token", { method: "POST" })).rejects.toBeInstanceOf(DemoNetworkRefused);
    expect(calls).toEqual([]);
  });

  it("names the refused address without its query string", async () => {
    const { jobnimbus, files } = handlers();
    const error = await createDemoFetch({ jobnimbus, files })("https://example.com/path?token=abc").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DemoNetworkRefused);
    expect((error as Error).message).toContain("https://example.com/path");
    expect((error as Error).message).not.toContain("token=abc");
  });

  it("routes each allowed address to its handler with method, headers and body", async () => {
    const { calls, jobnimbus, files, podium } = handlers();
    const demoFetch = createDemoFetch({ jobnimbus, files, podium });
    await demoFetch(new URL("https://app.jobnimbus.com/api1/jobs?size=1"), { method: "POST", body: "{\"name\":\"x\"}", headers: { Authorization: "Bearer k" } });
    await demoFetch("https://files.jobnimbus.com/demo/file-1.pdf");
    await demoFetch("https://api.podium.com/v4/locations");
    await demoFetch("https://app.jobnimbus.com:443/api1/account/users");
    expect(calls).toEqual([
      { route: "jobnimbus", url: "https://app.jobnimbus.com/api1/jobs?size=1", method: "POST", body: "{\"name\":\"x\"}", auth: "Bearer k" },
      { route: "files", url: "https://files.jobnimbus.com/demo/file-1.pdf", method: "GET", body: undefined, auth: null },
      { route: "podium", url: "https://api.podium.com/v4/locations", method: "GET", body: undefined, auth: null },
      { route: "jobnimbus", url: "https://app.jobnimbus.com/api1/account/users", method: "GET", body: undefined, auth: null },
    ]);
  });

  it("reads method, headers and body from a Request", async () => {
    const { calls, jobnimbus, files } = handlers();
    const request = new Request("https://app.jobnimbus.com/api1/tasks", { method: "PUT", body: "{\"a\":1}", headers: { authorization: "Bearer r" } });
    await createDemoFetch({ jobnimbus, files })(request);
    expect(calls).toEqual([{ route: "jobnimbus", url: "https://app.jobnimbus.com/api1/tasks", method: "PUT", body: "{\"a\":1}", auth: "Bearer r" }]);
  });

  it("never calls the global fetch, for allowed or refused addresses", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const { jobnimbus, files } = handlers();
    const demoFetch = createDemoFetch({ jobnimbus, files });
    await demoFetch("https://app.jobnimbus.com/api1/jobs");
    await demoFetch("https://example.com/").catch(() => undefined);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("installNetworkTrap", () => {
  it("makes every call to the replaced fetch fail, and restores the original", async () => {
    const original = vi.fn(async () => new Response("reached"));
    const target = { fetch: original as unknown as typeof fetch };
    const restore = installNetworkTrap(target);
    expect(target.fetch).not.toBe(original);
    await expect(target.fetch("https://app.jobnimbus.com/api1/jobs")).rejects.toBeInstanceOf(DemoNetworkRefused);
    await expect(target.fetch(new Request("https://api.podium.com/v4/locations"))).rejects.toBeInstanceOf(DemoNetworkRefused);
    expect(original).not.toHaveBeenCalled();
    restore();
    expect(target.fetch).toBe(original);
  });

  it("replaces the global fetch by default", async () => {
    const before = globalThis.fetch;
    const restore = installNetworkTrap();
    try {
      expect(globalThis.fetch).not.toBe(before);
      await expect(fetch("https://example.com/")).rejects.toBeInstanceOf(DemoNetworkRefused);
    } finally {
      restore();
    }
    expect(globalThis.fetch).toBe(before);
  });
});

// ---- Static checks over src/ ----

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) found.push(path);
  }
  return found;
}

/** Every module specifier a file names: static and dynamic imports, re-exports and require calls. */
function specifiers(text: string): string[] {
  const found: string[] = [];
  for (const pattern of [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of text.matchAll(pattern)) found.push(match[1]!);
  }
  return found;
}

/** Files reached from `start` through relative imports (".js" resolved to ".ts"). */
function reachable(start: string[], read: (path: string) => string | null): Set<string> {
  const seen = new Set<string>();
  const queue = [...start];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = read(file);
    if (text === null) continue;
    for (const spec of specifiers(text)) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
      queue.push(target);
    }
  }
  return seen;
}

const readSource = (path: string): string | null => {
  try { return readFileSync(path, "utf8"); } catch { return null; }
};

describe("demo isolation (static)", () => {
  it("no file in src/ imports a network module", () => {
    const network = /^(node:)?(http|https|http2|net|tls|dgram)$|^undici$/;
    const hits: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const spec of specifiers(text)) if (network.test(spec)) hits.push(`${relative(ROOT, file)}: ${spec}`);
      if (/\bnew\s+WebSocket\b/.test(text)) hits.push(`${relative(ROOT, file)}: WebSocket`);
    }
    expect(hits).toEqual([]);
  });

  it("finds an import of the demo when a Worker file has one", () => {
    const remote = join(SRC, "remote", "worker.ts");
    const files: Record<string, string> = {
      [remote]: "import { a } from \"../server.js\";",
      [join(SRC, "server.ts")]: "export { b } from \"./demo/index.js\";",
      [join(SRC, "demo", "index.ts")]: "",
    };
    expect(reachable([remote], (path) => files[path] ?? null)).toContain(join(SRC, "demo", "index.ts"));
  });

  it("src/remote/** never reaches src/demo/**, directly or through other modules", () => {
    const remote = sourceFiles(join(SRC, "remote"));
    const reached = reachable(remote, readSource);
    // The walk leaves src/remote: the Worker uses the shared server and config.
    expect(reached).toContain(join(SRC, "server.ts"));
    expect(reached).toContain(join(SRC, "config.ts"));
    const demo = [...reached].filter((path) => path.startsWith(join(SRC, "demo") + sep));
    expect(demo).toEqual([]);
  });
});

// ---- Turning the demo on ----

describe("demo configuration", () => {
  it.each([["1", true], ["true", true], [" TRUE ", true], ["0", false], ["false", false], ["", false], [undefined, false]])("OPS_MCP_DEMO=%j means %s", (raw, on) => {
    expect(parseDemoFlag(raw)).toBe(on);
  });

  it.each(["yes", "2", "demo", "on"])("refuses to start with OPS_MCP_DEMO=%s", (raw) => {
    expect(() => loadConfig({ OPS_MCP_DEMO: raw })).toThrow(/OPS_MCP_DEMO must be/);
    expect(() => loadConfig({ OPS_MCP_DEMO: raw, JOBNIMBUS_API_KEY: "unit-test-key" })).toThrow(/OPS_MCP_DEMO must be/);
    expect(() => demoRequested({ OPS_MCP_DEMO: raw }, ["--demo"])).toThrow(/OPS_MCP_DEMO must be/);
  });

  it("is on with the variable or with --demo", () => {
    expect(demoRequested({}, [])).toBe(false);
    expect(demoRequested({ OPS_MCP_DEMO: "0" }, ["--other"])).toBe(false);
    expect(demoRequested({ OPS_MCP_DEMO: "1" }, [])).toBe(true);
    expect(demoRequested({}, ["--demo"])).toBe(true);
  });

  it("needs no key and uses the ops profile, against the same locked address", () => {
    for (const config of [loadConfig({ OPS_MCP_DEMO: "1" }), loadConfig({}, { demo: true })]) {
      expect(config).toMatchObject({ demo: true, jobNimbusApiKey: DEMO_API_KEY, jobNimbusBaseUrl: JOBNIMBUS_DEFAULT_BASE_URL, permissionProfile: "ops" });
    }
    expect(() => loadConfig({ OPS_MCP_DEMO: "1", JOBNIMBUS_BASE_URL: "https://example.com/api1" })).toThrow(/JOBNIMBUS_BASE_URL/);
  });

  it("keeps a profile and an allowlist that are set", () => {
    expect(loadConfig({ OPS_MCP_DEMO: "1", OPS_MCP_PROFILE: "readonly" })).toMatchObject({ permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] });
    expect(loadConfig({ OPS_MCP_DEMO: "1", OPS_MCP_ALLOWED_TOOLS: "podium_get_call" }).allowedTools).toEqual(["podium_get_call"]);
  });

  it("refuses to start next to a real key, without repeating it", () => {
    const start = () => loadConfig({ OPS_MCP_DEMO: "1", JOBNIMBUS_API_KEY: "unit-test-key" });
    expect(start).toThrow("Demo mode refuses to start while JOBNIMBUS_API_KEY is set; unset it.");
    expect(() => loadConfig({ JOBNIMBUS_API_KEY: "unit-test-key" }, { demo: true })).toThrow(/refuses to start/);
  });

  it("leaves the normal configuration as it was: a key is required, readonly, no demo field", () => {
    expect(() => loadConfig({ OPS_MCP_DEMO: "0" })).toThrow("Missing required environment variable: JOBNIMBUS_API_KEY");
    const config = loadConfig({ JOBNIMBUS_API_KEY: "unit-test-key" });
    expect(config.permissionProfile).toBe("readonly");
    expect(config).not.toHaveProperty("demo");
  });

  it("cannot be turned on in the Worker: its variable is not read", async () => {
    const request = new Request("https://mcp.example/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ops_connection_info", arguments: {} } }),
    });
    const env = { OPS_MCP_DEMO: "1", JOBNIMBUS_API_KEY: "unit-test-key", USER_ROLES: "{\"ops@summit-roofing.example\":\"ops\"}" } as unknown as Parameters<typeof handleMcpRequest>[1];
    const body = await (await handleMcpRequest(request.clone() as Request, env, "ops@summit-roofing.example", vi.fn())).text();
    expect(body).toContain("credential_loaded");
    expect(body).not.toContain("demo");
    // Without its own key the Worker does not start at all, demo variable or not.
    const keyless = await handleMcpRequest(request, { ...env, JOBNIMBUS_API_KEY: "" } as typeof env, "ops@summit-roofing.example", vi.fn());
    expect(keyless.status).toBe(500);
  });
});

describe("enterDemoMode", () => {
  it("traps the global fetch and sends links to a reserved domain, until it is undone", async () => {
    const before = globalThis.fetch;
    expect(jobAppUrl("job-1")).toBe("https://app.jobnimbus.com/job/job-1/overview");
    const leave = enterDemoMode();
    try {
      await expect(fetch("https://app.jobnimbus.com/api1/jobs")).rejects.toBeInstanceOf(DemoNetworkRefused);
      expect(jobAppUrl("job-1")).toBe("https://app.jobnimbus.example/job/job-1/overview");
      expect(contactAppUrl("contact-1")).toBe("https://app.jobnimbus.example/contact/contact-1");
    } finally {
      leave();
    }
    expect(globalThis.fetch).toBe(before);
    expect(contactAppUrl("contact-1")).toBe("https://app.jobnimbus.com/contact/contact-1");
  });
});

describe("demo without any network", () => {
  it("answers all 52 tools and never calls the global fetch", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: DEMO_START });
    const spy = vi.spyOn(globalThis, "fetch");
    const demo = await startDemo();
    try {
      const job = "job-hartley-birch";
      const conversation_uid = podiumUid("conversation", 3);
      const location = podiumUid("location", 1);
      const steps: Array<[string, Json?]> = [
        ["ops_connection_info"], ["ops_reference"], ["jobnimbus_get_contact", { jnid: "contact-hartley" }], ["jobnimbus_get_job", { jnid: job }],
        ["jobnimbus_search_jobs", { query: "4101" }], ["jobnimbus_get_job_context", { jnid: job, include: ["financials", "files", "custom_fields"] }],
        ["jobnimbus_list_job_notes", { jnid: job }], ["jobnimbus_get_users"], ["jobnimbus_list_job_files", { jnid: job }],
        ["jobnimbus_get_job_file", { job_jnid: job, file_jnid: "file-hartley-permit" }], ["jobnimbus_jobs_by_status", { workflow: "Retail" }],
        ["jobnimbus_find_contacts", { query: "webb" }], ["jobnimbus_get_task", { jnid: "task-001" }], ["jobnimbus_find_tasks"], ["ops_recent_activity", { hours_back: 24 }],
        ["jobnimbus_schedule"], ["jobnimbus_get_job_financials", { jnid: job }], ["jobnimbus_list_finance_records", { kind: "estimates" }],
        ["jobnimbus_get_finance_record", { kind: "estimates", jnid: "estimate-hartley-birch" }], ["jobnimbus_list_products"],
        ["jobnimbus_signed_contracts_report", { month: "2026-12" }], ["jobnimbus_estimate_followups"],
        ["jobnimbus_invoices_report", { from_date: "2026-11-01", to_date: "2026-12-16" }], ["jobnimbus_sales_report", { month: "2026-12" }],
        ["jobnimbus_create_task", { title: "Call", record_type_name: "Task", date_start: "2026-12-17", related_id: job }],
        ["jobnimbus_update_task", { jnid: "task-002", is_completed: true }], ["jobnimbus_deactivate_task", { jnid: "task-003" }],
        ["jobnimbus_create_note", { primary_id: job, note: "A note." }], ["jobnimbus_update_note", { jnid: "activity-new-2", note: "Another note." }],
        ["jobnimbus_update_job_status", { jnid: job, status_name: "Job Scheduled" }],
        ["jobnimbus_create_contact", { first_name: "Nora", last_name: "Whitcomb" }],
        ["jobnimbus_create_job", { contact_id: "contact-webb", workflow: "Retail", address_line1: "7 Juniper Way" }],
        ["jobnimbus_update_job", { jnid: job, description: "Full reroof." }],
        ["jobnimbus_create_work_order", { job_id: "job-albright-larkspur", kind: "service_technician", items: [{ name: "Pipe boot", description: "Replace it" }] }],
        ["podium_list_locations"], ["podium_list_users"], ["podium_get_contact", { identifier: "+15555550110" }], ["podium_list_contacts"],
        ["podium_list_conversations"], ["podium_get_conversation", { uid: conversation_uid }], ["podium_unanswered_conversations"], ["podium_list_calls"],
        ["podium_get_call", { uid: podiumUid("call", 1) }], ["ops_customer_360", { phone: "+15555550110" }],
        ["podium_create_conversation_note", { conversation_uid, body: "A note." }], ["podium_create_contact", { name: "Nora Whitcomb", phone: "+15555550139", location_uids: [location] }],
        ["podium_update_contact", { identifier: "+15555550139", name: "Nora W." }],
      ];
      for (const [tool, args] of steps) {
        const result = await demo.call(tool, args);
        if (tool === "podium_create_contact") await demo.call(tool, { confirm: true, draft_id: result.draft_id });
      }
      const draft = async (body: string) => (await demo.call("podium_preview_message", { conversation_uid, body })).draft_id as string;
      const sendDraft = (await demo.call("podium_send_message", { conversation_uid, body: "One." })).draft_id as string;
      await demo.call("podium_send_message", { confirm: true, draft_id: sendDraft });
      const approved = await draft("Two.");
      await demo.call("podium_send_approved_message", { draft_id: approved });
      await demo.call("podium_message_draft_status", { draft_id: approved });
      await demo.call("podium_cancel_message_draft", { draft_id: await draft("Three.") });
      const called = new Set([...steps.map(([tool]) => tool), "podium_preview_message", "podium_send_message", "podium_send_approved_message", "podium_message_draft_status", "podium_cancel_message_draft"]);
      expect([...called].sort()).toEqual((await demo.client.listTools()).tools.map((tool) => tool.name).sort());
      expect(spy).not.toHaveBeenCalled();
    } finally {
      await demo.close();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});
