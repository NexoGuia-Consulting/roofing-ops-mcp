import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { parseRoles, roleFor } from "../src/remote/roles.js";
import { handleMcpRequest, serveMcpRequest, type McpHandlerEnv, type McpRequestLogLine } from "../src/remote/mcp-handler.js";
import { loadConfig } from "../src/config.js";
import { clearToolsListCache, createServer, toolsListCacheBuilds } from "../src/server.js";
import type { AuditStore } from "../src/remote/audit.js";
import { SETTINGS } from "./support/settings-fixture.js";
import { verifyIdToken } from "../src/remote/oidc.js";

const ROLES = JSON.stringify({ "Reader@Summit-Roofing.example": "readonly", "ops@summit-roofing.example": "ops" });

class MemoryAudit implements AuditStore {
  private confirmations = new MemoryConfirmations();
  rows = new Map<string, Record<string, unknown>>();
  failInsert = false;
  /** tool_usage rows (the usage log), kept apart from the write audit rows. */
  usage: unknown[][] = [];
  /** How the usage log fails, if it does: its insert rejects, or preparing it throws. */
  usageFailure: "none" | "reject" | "throw" = "none";
  prepare(query: string) {
    if (query.includes("tool_usage")) {
      if (this.usageFailure === "throw") throw new Error("tool_usage table missing");
      return {
        bind: (...values: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (this.usageFailure === "reject") throw new Error("d1 down");
            this.usage.push(values);
            return {};
          },
        }),
      };
    }
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) {
            if (this.failInsert) throw new Error("d1 down");
            const [id, started_at, email, action, target_id] = values;
            this.rows.set(String(id), { started_at, email, action, target_id, outcome: "pending" });
          } else {
            const [finished_at, outcome, detail, id] = values;
            Object.assign(this.rows.get(String(id)) ?? {}, { finished_at, outcome, detail });
          }
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

function env(audit = new MemoryAudit()): McpHandlerEnv & { AUDIT_DB: MemoryAudit } {
  return { JOBNIMBUS_API_KEY: "test-key-never-returned", USER_ROLES: ROLES, AUDIT_DB: audit };
}

function rpc(method: string, params: Record<string, unknown> = {}, id = 1): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

const initialize = () =>
  rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, 0);

const MODERN = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
};

/** Reads a streamed body to its end, or reports it still open after `ms` and cancels it. */
async function readUntilEnd(response: Response, ms = 1000): Promise<{ ended: boolean; text: string }> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + ms;
  let text = "";
  for (;;) {
    let markOpen: (value: "open") => void = () => undefined;
    const open = new Promise<"open">((resolve) => {
      markOpen = resolve;
    });
    const timer = setTimeout(() => markOpen("open"), Math.max(0, deadline - Date.now()));
    const next = await Promise.race([reader.read(), open]);
    clearTimeout(timer);
    if (next === "open") {
      await reader.cancel();
      return { ended: false, text };
    }
    if (next.done) return { ended: true, text };
    text += decoder.decode(next.value, { stream: true });
  }
}

/** A 2026-07-28 request: the `_meta` envelope in the body and the matching standard headers. */
function modernRpc(method: string, params: Record<string, unknown> = {}, id = 1, headers: Record<string, string> = {}): Request {
  const name: Record<string, string> = method === "tools/call" && typeof params.name === "string" ? { "Mcp-Name": params.name } : {};
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": method,
      ...name,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: ENVELOPE } }),
  });
}

/** Every era log line the handler wrote through console.log since the spy was set. */
function logLines(spy: MockInstance): McpRequestLogLine[] {
  return spy.mock.calls.map((call) => call[0] as McpRequestLogLine).filter((line) => line?.event === "mcp_request");
}

describe("USER_ROLES", () => {
  it("parses case-insensitively and rejects unknown users", () => {
    const roles = parseRoles(ROLES);
    expect(roleFor(roles, "reader@summit-roofing.example")).toBe("readonly");
    expect(roleFor(roles, " OPS@summit-roofing.example ")).toBe("ops");
    expect(roleFor(roles, "someone@else.example")).toBeNull();
    expect(roleFor(roles, undefined)).toBeNull();
  });

  it("fails closed on malformed configuration", () => {
    expect(() => parseRoles(undefined)).toThrow();
    expect(() => parseRoles("not json")).toThrow();
    expect(() => parseRoles("[]")).toThrow();
    expect(() => parseRoles(JSON.stringify({ "a@b.example": "owner" }))).toThrow();
    expect(() => parseRoles(JSON.stringify({ "not-an-email": "ops" }))).toThrow();
  });
});

describe("remote MCP handler", () => {
  it("refuses signed-in users who are not in USER_ROLES", async () => {
    const fetchMock = vi.fn();
    const response = await handleMcpRequest(rpc("tools/list"), env(), "stranger@summit-roofing.example", fetchMock);
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses requests without an identity", async () => {
    const response = await handleMcpRequest(rpc("tools/list"), env(), undefined, vi.fn());
    expect(response.status).toBe(403);
  });

  it("answers initialize and lists tools per profile", async () => {
    const init = await handleMcpRequest(initialize(), env(), "reader@summit-roofing.example", vi.fn());
    expect(init.status).toBe(200);
    expect(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("roofing-ops-mcp");

    const readonly = await handleMcpRequest(rpc("tools/list"), env(), "reader@summit-roofing.example", vi.fn());
    const readonlyTools = ((await readonly.json()) as { result: { tools: { name: string }[] } }).result.tools;
    expect(readonlyTools).toHaveLength(16);
    expect(readonlyTools.some((tool) => tool.name === "jobnimbus_create_note")).toBe(false);
    expect(readonlyTools.some((tool) => tool.name === "jobnimbus_get_job_financials")).toBe(false);

    const ops = await handleMcpRequest(rpc("tools/list"), env(), "ops@summit-roofing.example", vi.fn());
    expect(((await ops.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(34);
  });

  it("reports the HTTP transport and never the credential", async () => {
    const response = await handleMcpRequest(
      rpc("tools/call", { name: "ops_connection_info", arguments: {} }),
      env(),
      "reader@summit-roofing.example",
      vi.fn(),
    );
    const text = JSON.stringify(await response.json());
    expect(text).toContain("streamable-http");
    expect(text).not.toContain("test-key-never-returned");
  });

  it("records a successful write in the audit log without note text", async () => {
    const audit = new MemoryAudit();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ jnid: "note1", record_type_name: "Note", note: "secret text", primary: { id: "job1" } }), { status: 200 }),
    );
    const response = await handleMcpRequest(
      rpc("tools/call", { name: "jobnimbus_create_note", arguments: { note: "secret text", primary_id: "job1" } }),
      env(audit),
      "OPS@summit-roofing.example",
      fetchMock,
    );
    const body = (await response.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const rows = [...audit.rows.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: "ops@summit-roofing.example", action: "create_note", target_id: "job1", outcome: "ok" });
    expect(JSON.stringify(rows)).not.toContain("secret text");
  });

  it("records unconfirmed writes", async () => {
    const audit = new MemoryAudit();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") !== "GET") return new Response("{}", { status: 500 });
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/account/settings")) return new Response(JSON.stringify(SETTINGS));
      return new Response(JSON.stringify({ jnid: "job1", record_type: 1, record_type_name: "Retail", status_name: "Lead" }));
    });
    await handleMcpRequest(
      rpc("tools/call", { name: "jobnimbus_update_job_status", arguments: { jnid: "job1", status_name: "Cancelled" } }),
      env(audit),
      "ops@summit-roofing.example",
      fetchMock,
    );
    expect([...audit.rows.values()][0]).toMatchObject({ action: "update_job_status", outcome: "unconfirmed" });
  });

  it("records a contact rename as update_contact, not as a job update", async () => {
    const audit = new MemoryAudit();
    let contact: Record<string, unknown> = { jnid: "contact1", is_active: true, first_name: "Ann", last_name: "Lee", display_name: "Ann Lee" };
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if ((init?.method ?? "GET") === "PUT") {
        contact = { ...contact, ...(JSON.parse(String(init?.body)) as Record<string, unknown>) };
        return new Response(JSON.stringify(contact));
      }
      if (path.endsWith("/contacts/contact1")) return new Response(JSON.stringify(contact));
      return new Response(JSON.stringify({ count: 0, results: [] }));
    });
    const call = (args: Record<string, unknown>) => handleMcpRequest(
      rpc("tools/call", { name: "jobnimbus_update_job", arguments: { jnid: "contact1", last_name: "Leigh", ...args } }),
      env(audit), "ops@summit-roofing.example", fetchMock,
    );
    const draft = JSON.parse(((await (await call({})).json()) as { result: { content: { text: string }[] } }).result.content[0]!.text) as { status: string; draft_id: string };
    expect(draft.status).toBe("draft_not_sent");
    expect(audit.rows.size).toBe(0);
    await call({ confirm: true, draft_id: draft.draft_id });
    expect([...audit.rows.values()]).toEqual([expect.objectContaining({ action: "update_contact", target_id: "contact1", outcome: "ok" })]);
    expect(fetchMock.mock.calls.filter((c) => c[1]?.method === "PUT").map((c) => new URL(String(c[0])).pathname)).toEqual(["/api1/contacts/contact1"]);
  });

  it("does not send a write when the audit log is unavailable", async () => {
    const audit = new MemoryAudit();
    audit.failInsert = true;
    const fetchMock = vi.fn();
    const response = await handleMcpRequest(
      rpc("tools/call", { name: "jobnimbus_deactivate_task", arguments: { jnid: "task1" } }),
      env(audit),
      "ops@summit-roofing.example",
      fetchMock,
    );
    const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toContain("audit log is unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("update_note audits only the PUT", () => {
    const saved = { jnid: "note1", record_type_name: "Note", is_active: true, is_editable: true, note: "Old text" };
    function noteProvider(before: Record<string, unknown>) {
      let current = { ...before };
      return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if ((init?.method ?? "GET") === "PUT") {
          current = { ...current, ...(JSON.parse(String(init?.body)) as Record<string, unknown>) };
        }
        return new Response(JSON.stringify(current), { status: 200 });
      });
    }
    const call = (audit: MemoryAudit, fetchMock: ReturnType<typeof noteProvider>, note: string) => handleMcpRequest(
      rpc("tools/call", { name: "jobnimbus_update_note", arguments: { jnid: "note1", note } }),
      env(audit), "ops@summit-roofing.example", fetchMock,
    );
    const methods = (fetchMock: ReturnType<typeof noteProvider>) => fetchMock.mock.calls.map((c) => c[1]?.method ?? "GET");

    it("writes no audit row for unchanged text", async () => {
      const audit = new MemoryAudit();
      const fetchMock = noteProvider(saved);
      const body = (await (await call(audit, fetchMock, "Old text")).json()) as { result: { isError?: boolean } };
      expect(body.result.isError).toBeFalsy();
      expect(methods(fetchMock)).toEqual(["GET"]);
      expect(audit.rows.size).toBe(0);
    });

    it("writes no audit row when the pre-check blocks the update", async () => {
      const audit = new MemoryAudit();
      const fetchMock = noteProvider({ ...saved, is_editable: false });
      const body = (await (await call(audit, fetchMock, "New text")).json()) as { result: { isError?: boolean } };
      expect(body.result.isError).toBe(true);
      expect(methods(fetchMock)).toEqual(["GET"]);
      expect(audit.rows.size).toBe(0);
    });

    it("writes exactly one audit row for a sent PUT, without the note text", async () => {
      const audit = new MemoryAudit();
      const fetchMock = noteProvider(saved);
      const body = (await (await call(audit, fetchMock, "New text")).json()) as { result: { isError?: boolean } };
      expect(body.result.isError).toBeFalsy();
      expect(methods(fetchMock)).toEqual(["GET", "PUT", "GET"]);
      const rows = [...audit.rows.values()];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ email: "ops@summit-roofing.example", action: "update_note", target_id: "note1", outcome: "ok" });
      expect(JSON.stringify(rows)).not.toMatch(/New text|Old text/);
    });

    it("sends no PUT when the audit log is unavailable", async () => {
      const audit = new MemoryAudit();
      audit.failInsert = true;
      const fetchMock = noteProvider(saved);
      const body = (await (await call(audit, fetchMock, "New text")).json()) as { result: { isError?: boolean; content: { text: string }[] } };
      expect(body.result.isError).toBe(true);
      expect(body.result.content[0]?.text).toContain("audit log is unavailable");
      expect(methods(fetchMock)).toEqual(["GET"]);
    });
  });

  it("does not audit reads", async () => {
    const audit = new MemoryAudit();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ jnid: "job1", name: "Job" }), { status: 200 }));
    await handleMcpRequest(rpc("tools/call", { name: "jobnimbus_get_job", arguments: { jnid: "job1" } }), env(audit), "ops@summit-roofing.example", fetchMock);
    expect(audit.rows.size).toBe(0);
  });
});

describe("protocol eras", () => {
  let consoleLog: MockInstance;
  beforeEach(() => {
    consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => consoleLog.mockRestore());

  type ModernResult = { resultType?: string; ttlMs?: number; cacheScope?: string; _meta?: Record<string, unknown> };

  it("serves a 2025 initialize as JSON on the old transport and logs its version", async () => {
    const response = await handleMcpRequest(initialize(), env(), "reader@summit-roofing.example", vi.fn());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as { result: { protocolVersion: string } & ModernResult };
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.resultType).toBeUndefined();
    expect(logLines(consoleLog)).toEqual([{ event: "mcp_request", era: "legacy", protocol_version: "2025-06-18", method: "initialize" }]);
  });

  it("logs the MCP-Protocol-Version header of a later 2025 request, or none", async () => {
    const withHeader = rpc("tools/list");
    withHeader.headers.set("MCP-Protocol-Version", "2025-11-25");
    expect((await handleMcpRequest(withHeader, env(), "reader@summit-roofing.example", vi.fn())).status).toBe(200);
    expect((await handleMcpRequest(rpc("tools/list"), env(), "reader@summit-roofing.example", vi.fn())).status).toBe(200);
    expect(logLines(consoleLog)).toEqual([
      { event: "mcp_request", era: "legacy", protocol_version: "2025-11-25", method: "tools/list" },
      { event: "mcp_request", era: "legacy", protocol_version: "none", method: "tools/list" },
    ]);
  });

  it("serves a 2026-07-28 request through createMcpHandler with private, uncached list hints", async () => {
    const response = await handleMcpRequest(modernRpc("tools/list"), env(), "reader@summit-roofing.example", vi.fn());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { tools: { name: string }[] } & ModernResult };
    expect(body.result.tools).toHaveLength(16);
    expect(body.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(body.result._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "roofing-ops-mcp" });
    expect(logLines(consoleLog)).toEqual([{ event: "mcp_request", era: "modern", protocol_version: MODERN, method: "tools/list" }]);
  });

  it("checks the email before either era is served: the same 403 and 500 answers", async () => {
    const fetchMock = vi.fn();
    const stranger = await handleMcpRequest(modernRpc("tools/list"), env(), "stranger@summit-roofing.example", fetchMock);
    expect(stranger.status).toBe(403);
    expect(await stranger.json()).toMatchObject({
      error: { code: -32001, message: "This account is not authorized to use the Roofing Ops MCP. Ask the administrator to add it." },
    });
    expect((await handleMcpRequest(modernRpc("server/discover"), env(), undefined, fetchMock)).status).toBe(403);

    const broken = await handleMcpRequest(modernRpc("tools/list"), { ...env(), USER_ROLES: "not json" }, "reader@summit-roofing.example", fetchMock);
    expect(broken.status).toBe(500);
    expect(await broken.json()).toMatchObject({ error: { code: -32001, message: "Server access list is misconfigured." } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(logLines(consoleLog)).toEqual([]);
  });

  it("serves the same profile to both eras: ops sees 34 tools on 2026-07-28 too", async () => {
    const response = await handleMcpRequest(modernRpc("tools/list"), env(), "ops@summit-roofing.example", vi.fn());
    expect(((await response.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(34);
  });

  it("audits a 2026-07-28 write and still refuses it when the audit log is unavailable", async () => {
    const audit = new MemoryAudit();
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ jnid: "note1", record_type_name: "Note", note: "secret text", primary: { id: "job1" } }), { status: 200 }),
    );
    const call = (store: MemoryAudit, fetchImplementation: typeof fetch) => handleMcpRequest(
      modernRpc("tools/call", { name: "jobnimbus_create_note", arguments: { note: "secret text", primary_id: "job1" } }),
      env(store),
      "ops@summit-roofing.example",
      fetchImplementation,
    );
    const body = (await (await call(audit, fetchMock as unknown as typeof fetch)).json()) as { result: { isError?: boolean } & ModernResult };
    expect(body.result.isError).toBeFalsy();
    expect(body.result.resultType).toBe("complete");
    expect([...audit.rows.values()]).toEqual([expect.objectContaining({ email: "ops@summit-roofing.example", action: "create_note", outcome: "ok" })]);

    const down = new MemoryAudit();
    down.failInsert = true;
    const blocked = vi.fn();
    const refused = (await (await call(down, blocked)).json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0]?.text).toContain("audit log is unavailable");
    expect(blocked).not.toHaveBeenCalled();
  });

  it("writes the 2026-07-28 tool call to the usage log", async () => {
    const audit = new MemoryAudit();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ jnid: "job1", name: "Job" }), { status: 200 }));
    await handleMcpRequest(modernRpc("tools/call", { name: "jobnimbus_get_job", arguments: { jnid: "job1" } }), env(audit), "reader@summit-roofing.example", fetchMock);
    expect(audit.usage).toHaveLength(1);
    expect(audit.usage[0]).toContain("jobnimbus_get_job");
  });

  it("still answers a 2026-07-28 tool call when the usage log fails (fail-open)", async () => {
    for (const failure of ["reject", "throw"] as const) {
      const audit = new MemoryAudit();
      audit.usageFailure = failure;
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ jnid: "job1", name: "Invented Job" }), { status: 200 }));
      const response = await handleMcpRequest(modernRpc("tools/call", { name: "jobnimbus_get_job", arguments: { jnid: "job1" } }), env(audit), "reader@summit-roofing.example", fetchMock);
      expect(response.status, failure).toBe(200);
      const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } & ModernResult };
      expect(body.result.isError, failure).toBeFalsy();
      expect(body.result.resultType).toBe("complete");
      expect(body.result.content[0]?.text).toContain("Invented Job");
      expect(audit.usage).toHaveLength(0);
    }
  });

  it("ends a 2026-07-28 subscriptions/listen at once: a server built for one request can never send a notification", async () => {
    const response = await handleMcpRequest(
      modernRpc("subscriptions/listen", { notifications: { toolsListChanged: true } }, 5),
      env(),
      "reader@summit-roofing.example",
      vi.fn(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const { ended, text } = await readUntilEnd(response);
    expect(ended).toBe(true);
    // The acknowledgement honors the request (the capability is advertised), then the final result ends it.
    expect(text).toContain("notifications/subscriptions/acknowledged");
    expect(text).toContain('"toolsListChanged":true');
    expect(text).toContain('"id":5,"result":{"resultType":"complete"');
  });

  it("keeps request text out of the log line: arguments never, odd versions and methods as fixed words", async () => {
    await handleMcpRequest(
      modernRpc("tools/call", { name: "jobnimbus_create_note", arguments: { note: "secret text 555-0100", primary_id: "job1" } }),
      env(),
      "ops@summit-roofing.example",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    const odd = rpc("initialize", { protocolVersion: "<b>not a version</b>", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    await handleMcpRequest(odd, env(), "reader@summit-roofing.example", vi.fn());
    await handleMcpRequest(rpc("a method with spaces and secret text"), env(), "reader@summit-roofing.example", vi.fn());
    const lines = logLines(consoleLog);
    expect(lines).toEqual([
      { event: "mcp_request", era: "modern", protocol_version: MODERN, method: "tools/call" },
      { event: "mcp_request", era: "legacy", protocol_version: "unrecognized", method: "initialize" },
      { event: "mcp_request", era: "legacy", protocol_version: "none", method: "other" },
    ]);
    expect(JSON.stringify(consoleLog.mock.calls)).not.toMatch(/secret|555-0100|job1|not a version/);
  });

  it("builds one tools/list answer for both eras and gives each era its own wire shape", async () => {
    for (const order of [["legacy", "modern"], ["modern", "legacy"]] as const) {
      clearToolsListCache();
      const answers: Record<string, { tools: { name: string }[] } & ModernResult> = {};
      for (const era of order) {
        const request = era === "legacy" ? rpc("tools/list") : modernRpc("tools/list");
        const response = await handleMcpRequest(request, env(), "reader@summit-roofing.example", vi.fn());
        answers[era] = ((await response.json()) as { result: { tools: { name: string }[] } & ModernResult }).result;
      }
      expect(toolsListCacheBuilds(), order.join(" then ")).toBe(1);
      expect(answers.modern).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
      expect(answers.legacy).not.toHaveProperty("resultType");
      expect(answers.legacy).not.toHaveProperty("ttlMs");
      expect(answers.legacy).not.toHaveProperty("cacheScope");
      expect(answers.legacy).not.toHaveProperty("_meta");
      expect(answers.modern!.tools.map((tool) => tool.name)).toEqual(answers.legacy!.tools.map((tool) => tool.name));
      expect(answers.modern!.tools).toEqual(answers.legacy!.tools);
    }
  });

  describe("2025-era answers are the same as on the transport alone", () => {
    const config = loadConfig({ JOBNIMBUS_API_KEY: "test-key-never-returned", OPS_MCP_PROFILE: "readonly" });
    config.transport = "streamable-http";
    const build = () => createServer(config, vi.fn() as unknown as typeof fetch);

    async function transportAlone(request: Request): Promise<Response> {
      const server = build();
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        void server.close().catch(() => undefined);
      }
    }

    /**
     * Node builds a Request from a string without a Content-Length header; HTTP
     * clients normally send one. A declared length decides whether a body over
     * the limit is refused before it is read, so each case runs both ways.
     */
    const withLength = (request: Request, body: string) => {
      const copy = new Request(request, { body });
      copy.headers.set("Content-Length", String(new TextEncoder().encode(body).length));
      return copy;
    };
    const post = (body: string, headers: Record<string, string> = {}) => (declareLength = false) => {
      const request = new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
        body,
      });
      return declareLength ? withLength(request, body) : request;
    };
    const message = (method: string, params: Record<string, unknown> = {}, id: number | null = 3) =>
      JSON.stringify(id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params });

    const cases: [string, (declareLength?: boolean) => Request][] = [
      ["initialize 2025-11-25", post(message("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } }))],
      ["initialize with an unsupported version", post(message("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "t", version: "1" } }))],
      ["tools/list", post(message("tools/list"), { "MCP-Protocol-Version": "2025-11-25" })],
      ["tools/call", post(message("tools/call", { name: "ops_connection_info", arguments: {} }))],
      ["an unknown tool", post(message("tools/call", { name: "jobnimbus_list_jobs", arguments: {} }))],
      ["invalid arguments", post(message("tools/call", { name: "jobnimbus_search_jobs", arguments: { query: 5 } }))],
      ["server/discover without an envelope", post(message("server/discover"))],
      ["ping", post(message("ping"))],
      ["a notification", post(message("notifications/initialized", {}, null))],
      ["a batch", post(`[${message("tools/list", {}, 1)},${message("ping", {}, 2)}]`)],
      ["a JSON-RPC response", post(JSON.stringify({ jsonrpc: "2.0", id: 9, result: {} }))],
      ["malformed JSON", post("{not json")],
      ["a body starting with a byte-order mark", post(`\uFEFF${message("tools/list")}`)],
      ["a body starting with two byte-order marks", post(`\uFEFF\uFEFF${message("tools/list")}`)],
      ["an empty body", post("")],
      ["text/plain", post(message("tools/list"), { "Content-Type": "text/plain" })],
      ["Accept without event-stream", post(message("tools/list"), { Accept: "application/json" })],
      ["a 2025 version header that is not supported", post(message("tools/list"), { "MCP-Protocol-Version": "1999-01-01" })],
      ["an Mcp-Method header that matches", post(message("tools/list"), { "Mcp-Method": "tools/list" })],
      ["an Mcp-Method header that does not match", post(message("tools/list"), { "Mcp-Method": "tools/call" })],
      ["GET naming 2026-07-28 in its header", () => new Request("https://mcp.example/mcp", { method: "GET", headers: { Accept: "text/event-stream", "MCP-Protocol-Version": MODERN } })],
      ["DELETE", () => new Request("https://mcp.example/mcp", { method: "DELETE" })],
      ["PUT", () => new Request("https://mcp.example/mcp", { method: "PUT", body: "{}" })],
    ];

    it.each(cases)("%s", async (_label, request) => {
      const expected = await transportAlone(request());
      const expectedHeaders = [...expected.headers];
      const expectedText = await expected.text();
      for (const declareLength of [false, true]) {
        const actual = await serveMcpRequest(request(declareLength), build, () => undefined);
        expect(actual.status, `Content-Length declared: ${declareLength}`).toBe(expected.status);
        expect([...actual.headers]).toEqual(expectedHeaders);
        expect(await actual.text()).toBe(expectedText);
      }
    });

    it("JSON that is not a JSON-RPC message: the same 400 as on the transport alone, but with -32600 from the SDK's own check", async () => {
      // isLegacyRequest does not call these 2025-era requests, so the SDK's modern
      // path answers them (the SDK requires that). No client sends them.
      for (const body of ["null", JSON.stringify({ hello: "world" })]) {
        const expected = await transportAlone(post(body)());
        expect(expected.status).toBe(400);
        expect(await expected.json()).toMatchObject({ error: { code: -32700, message: "Parse error: Invalid JSON-RPC message" } });
        for (const declareLength of [false, true]) {
          const actual = await serveMcpRequest(post(body)(declareLength), build, () => undefined);
          expect(actual.status).toBe(400);
          expect(await actual.json()).toMatchObject({ error: { code: -32600 }, id: null });
        }
      }
    });

    it("a body without the envelope whose header names 2026-07-28: 400 as on the transport alone, but with the SDK's -32602 or -32020", async () => {
      // A broken client: the header claims the new protocol, the body does not.
      for (const [method, code] of [["tools/list", -32602], ["initialize", -32020]] as const) {
        const request = post(message(method), { "MCP-Protocol-Version": MODERN });
        const expected = await transportAlone(request());
        expect(expected.status).toBe(400);
        expect(await expected.json()).toMatchObject({ error: { code: -32000 } });
        for (const declareLength of [false, true]) {
          const actual = await serveMcpRequest(request(declareLength), build, () => undefined);
          expect(actual.status).toBe(400);
          expect(await actual.json()).toMatchObject({ error: { code } });
        }
      }
    });

    it("GET still opens the empty event stream (200)", async () => {
      const get = () => new Request("https://mcp.example/mcp", { method: "GET", headers: { Accept: "text/event-stream" } });
      const expected = await transportAlone(get());
      const actual = await serveMcpRequest(get(), build, () => undefined);
      expect(actual.status).toBe(200);
      expect(actual.status).toBe(expected.status);
      expect(actual.headers.get("content-type")).toBe(expected.headers.get("content-type"));
      await Promise.all([actual.body?.cancel(), expected.body?.cancel()]);
    });

    it("a body over the 4 MiB limit is still refused with 413, with or without a declared length", async () => {
      const big = post(message("tools/list", { padding: "x".repeat(4 * 1024 * 1024) }));
      const expected = await transportAlone(big());
      expect(expected.status).toBe(413);
      const expectedText = await expected.text();
      for (const declareLength of [false, true]) {
        const actual = await serveMcpRequest(big(declareLength), build, () => undefined);
        expect(actual.status).toBe(413);
        expect(actual.headers.get("content-type")).toBe(expected.headers.get("content-type"));
        expect(await actual.text()).toBe(expectedText);
      }
    });

    it("a body over the limit without a declared length gets its 413 before Content-Type is checked", async () => {
      // The router has read it up to the limit, so it answers the SDK's own 413
      // itself; on its own the transport checked Content-Type first (415). With a
      // declared length nothing is read and the leg answers as the plain transport does.
      const big = post(message("tools/list", { padding: "x".repeat(4 * 1024 * 1024) }), { "Content-Type": "text/plain" });
      const expected = await transportAlone(big());
      expect(expected.status).toBe(415);
      expect((await serveMcpRequest(big(false), build, () => undefined)).status).toBe(413);
      const declared = await serveMcpRequest(big(true), build, () => undefined);
      expect(declared.status).toBe(415);
      expect(await declared.text()).toBe(await expected.text());
    });

    it("a small body that declares a length over the limit is refused with 413 as the plain transport does", async () => {
      const lying = () => {
        const request = post(message("tools/list"))();
        request.headers.set("Content-Length", String(5 * 1024 * 1024));
        return request;
      };
      const expected = await transportAlone(lying());
      expect(expected.status).toBe(413);
      const actual = await serveMcpRequest(lying(), build, () => undefined);
      expect(actual.status).toBe(413);
      expect(await actual.text()).toBe(await expected.text());
    });

    it("a body stream that fails while it is read gets a 400 parse error, never an exception", async () => {
      for (const declareLength of [false, true]) {
        const failing = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
            controller.error(new Error("client went away"));
          },
        });
        const request = new Request("https://mcp.example/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(declareLength ? { "Content-Length": "40" } : {}) },
          body: failing,
          duplex: "half",
        } as RequestInit);
        const counted = vi.fn(build);
        const response = await serveMcpRequest(request, counted, () => undefined);
        expect(response.status, `Content-Length declared: ${declareLength}`).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: -32700 }, id: null });
        expect(counted).not.toHaveBeenCalled();
      }
    });

    it("reads the body once and never copies it, with or without a declared length (CPU on the Workers Free plan)", async () => {
      const current = modernRpc("tools/list");
      const currentBody = await current.text();
      const requests = {
        legacyWithLength: post(message("tools/list"))(true),
        modernWithLength: withLength(new Request(current.url, { method: "POST", headers: current.headers, body: currentBody }), currentBody),
        legacyWithoutLength: post(message("tools/list"))(false),
      };
      const clone = vi.spyOn(Request.prototype, "clone");
      try {
        for (const [label, request] of Object.entries(requests)) {
          clone.mockClear();
          const response = await serveMcpRequest(request, build, () => undefined);
          expect(response.status, label).toBe(200);
          expect(clone.mock.calls.length, label).toBe(0);
        }
      } finally {
        clone.mockRestore();
      }
    });

    it("builds at most one server per request", async () => {
      const counted = vi.fn(build);
      await serveMcpRequest(post(message("tools/list"))(), counted, () => undefined);
      await serveMcpRequest(modernRpc("tools/list"), counted, () => undefined);
      await serveMcpRequest(modernRpc("tools/list", {}, 1, { "MCP-Protocol-Version": "2099-01-01" }), counted, () => undefined);
      expect(counted).toHaveBeenCalledTimes(2);
    });
  });
});

describe("Access ID token verification", () => {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

  async function signed(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }) {
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const data = `${b64(header)}.${b64(claims)}`;
    const signature = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(data))).toString("base64url");
    return { token: `${data}.${signature}`, key: pair.publicKey };
  }

  const expected = { issuer: "https://team.cloudflareaccess.com/cdn-cgi/access/sso/oidc/abc", audience: "abc", nonce: "n1", jwksUri: "https://x/jwks" };
  const good = { iss: expected.issuer, aud: "abc", exp: 2_000, iat: 1_000, nonce: "n1", email: "ops@summit-roofing.example", sub: "u1" };

  it("accepts a valid token", async () => {
    const { token, key } = await signed(good);
    await expect(verifyIdToken(token, expected, async () => key, 1_500)).resolves.toMatchObject({ email: "ops@summit-roofing.example" });
  });

  it.each([
    ["issuer", { iss: "https://evil.example" }],
    ["audience", { aud: "other" }],
    ["expiry", { exp: 1_000 }],
    ["nonce", { nonce: "replayed" }],
  ])("rejects a wrong %s", async (_label, change) => {
    const { token, key } = await signed({ ...good, ...change });
    await expect(verifyIdToken(token, expected, async () => key, 1_500)).rejects.toThrow();
  });

  it("rejects a token signed by another key and non-RS256 tokens", async () => {
    const { token } = await signed(good);
    const other = await signed(good);
    await expect(verifyIdToken(token, expected, async () => other.key, 1_500)).rejects.toThrow("signature");
    const none = await signed(good, { alg: "none", kid: "k1" });
    await expect(verifyIdToken(none.token, expected, async () => none.key, 1_500)).rejects.toThrow("algorithm");
  });
});
