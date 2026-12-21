import { applyD1Migrations, createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";
import { PodiumTokenStore } from "../../src/podium/tokens.js";
import { clearToolsListCache, toolsListCacheBuilds } from "../../src/server.js";

/**
 * Runs inside the Workers runtime (workerd), not Node, so differences such as
 * which fetch options workerd accepts (redirect modes, AbortSignal), D1 SQL,
 * AsyncLocalStorage through nodejs_compat and Web Crypto are exercised for
 * real. Outbound requests go to the invented JobNimbus stand-in in
 * vitest.workers.config.ts; D1 is a local copy with the migrations applied.
 */

function call(name: string, args: Record<string, unknown>): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

async function runTool(name: string, args: Record<string, unknown>) {
  const ctx = createExecutionContext();
  // No fetch override: the client uses the runtime's own fetch.
  const response = await handleMcpRequest(call(name, args), env, "Reader@Summit-Roofing.example", undefined, (promise) => ctx.waitUntil(promise));
  const body = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  await waitOnExecutionContext(ctx);
  return body.result;
}

async function usageRows() {
  const { results } = await env.AUDIT_DB.prepare("SELECT tool, email, started_at, duration_ms, outcome FROM tool_usage ORDER BY started_at").all();
  return results;
}

describe("Worker in the Workers runtime", () => {
  beforeEach(async () => {
    // D1 storage is shared between these tests: apply the migrations once (applyD1Migrations skips
    // those already applied; 0004 adds columns, so its statements cannot run twice) and empty the usage table.
    await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
    await env.AUDIT_DB.prepare("DELETE FROM tool_usage").run();
  });

  it("applies the current role to cached JobNimbus fields on each MCP request", async () => {
    const email = "office@summit-roofing.example";
    const settings = { workflows: [], custom_fields_job: [
      { title: "Subdivision", field: "cf_string_21", type: "string" },
      { title: "Access Code", field: "cf_string_22", type: "string" },
    ] };
    const job = { jnid: "job-1", Subdivision: "Stonegate", cf_string_22: "Private gate" };
    const fetchMock = vi.fn<typeof fetch>(async (url) => Response.json(String(url).endsWith("account/settings") ? settings : job));
    for (const role of ["ops", "readonly", "admin", "readonly"]) {
      const bindings = { ...env, JOBNIMBUS_API_KEY: "fictional-field-test", USER_ROLES: JSON.stringify({ [email]: role }) };
      const response = await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-1" }), bindings, email, fetchMock);
      const body = await response.text();
      expect(body).toContain("Stonegate");
      expect(body.includes("Private gate")).toBe(role !== "readonly");
    }
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("account/settings"))).toHaveLength(1);
    const rows = await env.AUDIT_DB.prepare("SELECT * FROM tool_usage WHERE email = ?").bind(email).all();
    expect(rows.results).toHaveLength(4);
    expect(JSON.stringify(rows.results)).not.toContain("Private gate");
  });

  it("loads the deployed entry point and refuses /mcp without a token", async () => {
    const response = await SELF.fetch("https://roofing-ops-mcp.example/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("Bearer");
  });

  it("serves the OAuth authorization server metadata", async () => {
    const response = await SELF.fetch("https://roofing-ops-mcp.example/.well-known/oauth-authorization-server");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { token_endpoint?: string };
    expect(body.token_endpoint).toMatch(/\/token$/);
  });

  it("previews a Podium text, serves its card and sends it once from the card's button, on the real D1", async () => {
    const key = "workers-test-podium-key-0123456789abcdef";
    const settings = { ...env, USER_ROLES: JSON.stringify({ "ops@summit-roofing.example": "ops" }), PODIUM_CLIENT_ID: "id", PODIUM_CLIENT_SECRET: "secret", PODIUM_TOKEN_KEY: key };
    await new PodiumTokenStore(env.OAUTH_KV, key).save({ access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000, connected_by: "ops@summit-roofing.example", connected_at: "2026-12-01T00:00:00Z" });
    const to = "+15555550100";
    const podium = vi.fn<typeof fetch>(async (_url, init) => Response.json({ data: init?.method === "POST" ? { uid: "msg-1" } : { uid: "c1", name: "Ana B", channels: [{ type: "phone", identifier: to }] }, metadata: {} }));
    const ask = async (method: string, params: Record<string, unknown>) => {
      const ctx = createExecutionContext();
      const response = await handleMcpRequest(new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, "Mcp-Name": String(params.name ?? params.uri),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
        } } }),
      }), settings, "Ops@Summit-Roofing.example", podium, (promise) => ctx.waitUntil(promise));
      const body = (await response.json()) as { result: Record<string, any> };
      await waitOnExecutionContext(ctx);
      return body.result;
    };
    const preview = await ask("tools/call", { name: "podium_preview_message", arguments: { location_uid: "11111111-1111-4111-8111-111111111111", channel_type: "phone", to, body: "invented text" } });
    expect(preview.structuredContent).toMatchObject({ status: "draft_not_sent", text: "invented text" });
    const card = await ask("resources/read", { uri: "ui://roofing-ops/podium-send-card.html" });
    expect(card.contents[0]._meta.ui.domain).toMatch(/^[0-9a-f]{32}\.claudemcpcontent\.com$/);
    const press = () => ask("tools/call", { name: "podium_send_approved_message", arguments: { draft_id: preview.structuredContent.draft_id } });
    expect((await press()).structuredContent.status).toBe("sent_to_podium");
    expect((await press()).structuredContent).toMatchObject({ status: "not_sent", note: expect.stringMatching(/already used/) });
    // The card drawn again asks where its draft stands; Cancel comes too late.
    const draftId = preview.structuredContent.draft_id;
    expect((await ask("tools/call", { name: "podium_message_draft_status", arguments: { draft_id: draftId } })).structuredContent.state).toBe("sent");
    expect((await ask("tools/call", { name: "podium_cancel_message_draft", arguments: { draft_id: draftId } })).structuredContent.state).toBe("sent");
    expect(podium.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect((await usageRows()).map((row) => row.tool).sort()).toEqual(["podium_cancel_message_draft", "podium_message_draft_status", "podium_preview_message", "podium_send_approved_message", "podium_send_approved_message"]);
    // Each call has its own trace id, and the send's audit row has the trace id of the press that sent it.
    const traced = (await env.AUDIT_DB.prepare("SELECT tool, outcome, trace_id FROM tool_usage").all()).results as { tool: string; outcome: string; trace_id: string }[];
    for (const row of traced) expect(row.trace_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(traced.map((row) => row.trace_id)).size).toBe(5);
    const sends = (await env.AUDIT_DB.prepare("SELECT trace_id FROM audit_log WHERE id = ? AND action = 'podium_send_message'").bind(draftId).all()).results;
    const pressOk = traced.filter((row) => row.tool === "podium_send_approved_message" && row.outcome === "ok");
    expect(pressOk).toHaveLength(1);
    expect(sends).toEqual([{ trace_id: pressOk[0]!.trace_id }]);
  });

  it("returns the largest job file whole through the runtime's fetch, in both protocol eras, and records it on the real D1", async () => {
    await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
    for (const era of ["legacy", "modern"] as const) {
      const ctx = createExecutionContext();
      const request = new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(era === "modern" ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "jobnimbus_get_job_file" } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: {
            name: "jobnimbus_get_job_file", arguments: { job_jnid: "job-invented-1", file_jnid: "whole" },
            ...(era === "modern" ? { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } } } : {}),
          },
        }),
      });
      const response = await handleMcpRequest(request, env, "Reader@Summit-Roofing.example", undefined, (promise) => ctx.waitUntil(promise));
      const { content } = ((await response.json()) as { result: { content: Record<string, any>[] } }).result;
      await waitOnExecutionContext(ctx);
      const file = atob(content[1]!.resource.blob);
      expect(file.length).toBe(2_097_152);
      expect(file.startsWith("%PDF-1.4\naaa")).toBe(true);
      expect(content[0]!.text).not.toContain("Signature");
    }
    const { results } = await env.AUDIT_DB.prepare("SELECT email, action, target_id, outcome, detail FROM audit_log").all();
    expect(results).toEqual(Array(2).fill({ email: "reader@summit-roofing.example", action: "download_file", target_id: "job-invented-1:whole", outcome: "ok", detail: null }));
  });

  it("gives up on a file that stops halfway when the timeout passes", async () => {
    const response = await handleMcpRequest(call("jobnimbus_get_job_file", { job_jnid: "job-invented-1", file_jnid: "stalled" }), { ...env, JOBNIMBUS_TIMEOUT_MS: "1000" }, "reader@summit-roofing.example");
    const { result } = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("before the configured timeout");
  });

  it("reads a JobNimbus job with the runtime's fetch and logs the call in D1", async () => {
    const result = await runTool("jobnimbus_get_job", { jnid: "job-invented-1" });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("Invented Test Job");
    expect(result.content[0]!.text).not.toContain("test-key-workers-runtime");

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: "jobnimbus_get_job", email: "reader@summit-roofing.example", outcome: "ok" });
    expect(Number.isInteger(rows[0]!.duration_ms)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("job-invented-1");
  });

  it("never follows a JobNimbus redirect and reports it as an error, not an empty result", async () => {
    const result = await runTool("jobnimbus_get_job", { jnid: "redirected" });
    expect(result.isError).toBe(true);
    expect(await usageRows()).toEqual([expect.objectContaining({ tool: "jobnimbus_get_job", outcome: "error" })]);
  });

  it("builds the tools/list answer once and serves the next request from the cache, in both protocol eras", async () => {
    clearToolsListCache();
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const list = async (modern: boolean) => {
      const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
      const response = await handleMcpRequest(new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(modern ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: modern ? { _meta: meta } : {} }),
      }), env, "Reader@Summit-Roofing.example");
      expect(response.status).toBe(200);
      return response.text();
    };
    try {
      const first = await list(false);
      const second = await list(false);
      const modern = JSON.parse(await list(true)) as { result: { tools: unknown[]; cacheScope?: string } };
      expect((JSON.parse(first) as { result: { tools: unknown[] } }).result.tools).toHaveLength(16);
      expect(second).toBe(first);
      expect(modern.result.tools).toEqual((JSON.parse(first) as { result: { tools: unknown[] } }).result.tools);
      expect(modern.result.cacheScope).toBe("private");
      expect(toolsListCacheBuilds()).toBe(1);
      expect(consoleLog.mock.calls.map((call) => call[0])).toEqual([
        { event: "mcp_request", era: "legacy", protocol_version: "none", method: "tools/list" },
        { event: "mcp_request", era: "legacy", protocol_version: "none", method: "tools/list" },
        { event: "mcp_request", era: "modern", protocol_version: "2026-07-28", method: "tools/list" },
      ]);
    } finally {
      consoleLog.mockRestore();
    }
  });

  it("keeps answering reads when the tool_usage table is missing", async () => {
    // Renamed, not dropped, and restored afterwards: the migrations are applied once, so a dropped table would not come back.
    await env.AUDIT_DB.prepare("ALTER TABLE tool_usage RENAME TO tool_usage_hidden").run();
    try {
      const result = await runTool("jobnimbus_get_job", { jnid: "job-invented-1" });
      expect(result.isError).toBeFalsy();
      expect(result.content[0]!.text).toContain("Invented Test Job");
    } finally {
      await env.AUDIT_DB.prepare("ALTER TABLE tool_usage_hidden RENAME TO tool_usage").run();
    }
  });
});
