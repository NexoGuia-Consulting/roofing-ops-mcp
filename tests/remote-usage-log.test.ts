import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { JobNimbusClient } from "../src/jobnimbus/client.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { registerTools } from "../src/mcp/register-tools.js";
import type { PodiumClient } from "../src/podium/client.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import { AuditingJobNimbusClient, toolUsageRecorder, type AuditStore } from "../src/remote/audit.js";
import { countUpstreamRequest, upstreamRequestCount } from "../src/request-count.js";
import { withToolUsage, type ToolUsage } from "../src/tool-usage.js";
import { currentTraceId, withTraceId } from "../src/trace-id.js";
import { insertedRow } from "./support/audit-insert.js";

const ROLES = JSON.stringify({ "reader@summit-roofing.example": "readonly", "ops@summit-roofing.example": "ops" });

type Row = Record<string, unknown>;

/** In-memory D1 stand-in for both tables; each table can be made to fail on its own. */
class MemoryDb implements AuditStore {
  audit: Row[] = [];
  usage: Row[] = [];
  failAudit = false;
  /** "reject": run() rejects; "throw": prepare() throws; "hang": run() never settles until released. */
  usageFailure: "none" | "reject" | "throw" | "hang" = "none";
  private release: (() => void)[] = [];

  prepare(query: string) {
    if (query.includes("tool_usage")) {
      if (this.usageFailure === "throw") throw new Error("no such table: tool_usage");
      return {
        bind: (...values: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (this.usageFailure === "reject") throw new Error("no such table: tool_usage");
            if (this.usageFailure === "hang") await new Promise<void>((resolve) => this.release.push(resolve));
            const { table, row } = insertedRow(query, values);
            expect(table).toBe("tool_usage");
            this.usage.push(row);
            return { success: true, meta: { changes: 1 } };
          },
        }),
      };
    }
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.startsWith("INSERT")) {
            if (this.failAudit) throw new Error("d1 down");
            const { table, row } = insertedRow(query, values);
            expect(table).toBe("audit_log");
            this.audit.push(row);
          } else {
            Object.assign(this.audit.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          }
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }

  releaseAll() {
    for (const resolve of this.release.splice(0)) resolve();
  }
}

function env(db: MemoryDb): McpHandlerEnv {
  return { JOBNIMBUS_API_KEY: "test-key-never-returned", USER_ROLES: ROLES, AUDIT_DB: db };
}

function call(name: string, args: Record<string, unknown>): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

const MODERN = "2026-07-28";

/** The same tool call as a 2026-07-28 request (the `_meta` envelope and the standard headers). */
function modernCall(name: string, args: Record<string, unknown>): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name, arguments: args, _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      } },
    }),
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const okJob = () => vi.fn(async () => new Response(JSON.stringify({ jnid: "job-invented-1", name: "Invented Job" }), { status: 200 }));

async function result(response: Response) {
  return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

describe("tool usage log (remote)", () => {
  it("records one row per tool call with tool, email, start time, duration and outcome, and no arguments", async () => {
    const db = new MemoryDb();
    const before = Date.now();
    const response = await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db), "Reader@Summit-Roofing.example", okJob());
    expect((await result(response)).isError).toBeFalsy();

    expect(db.usage).toHaveLength(1);
    const row = db.usage[0]!;
    expect(row).toMatchObject({ tool: "jobnimbus_get_job", email: "reader@summit-roofing.example", outcome: "ok" });
    expect(Object.keys(row).sort()).toEqual(["duration_ms", "email", "id", "outcome", "started_at", "tool", "trace_id"]);
    expect(row.trace_id).toMatch(UUID);
    expect(typeof row.id).toBe("string");
    expect(Number.isInteger(row.duration_ms)).toBe(true);
    expect(row.duration_ms as number).toBeGreaterThanOrEqual(0);
    expect(Date.parse(String(row.started_at))).toBeGreaterThanOrEqual(before - 1000);
    expect(String(row.started_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    // Never the arguments or any record text.
    expect(JSON.stringify(db.usage)).not.toContain("job-invented-1");
    expect(JSON.stringify(db.usage)).not.toContain("Invented Job");
    // Reads are not in the write audit.
    expect(db.audit).toHaveLength(0);
  });

  it("records an error result as outcome error", async () => {
    const db = new MemoryDb();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));
    const response = await handleMcpRequest(call("jobnimbus_get_job", { jnid: "missing" }), env(db), "reader@summit-roofing.example", fetchMock);
    expect((await result(response)).isError).toBe(true);
    expect(db.usage).toEqual([expect.objectContaining({ tool: "jobnimbus_get_job", outcome: "error" })]);
  });

  it("records nothing for requests that are not tool calls, or from refused users", async () => {
    const db = new MemoryDb();
    await handleMcpRequest(
      new Request("https://mcp.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
      env(db),
      "reader@summit-roofing.example",
      vi.fn(),
    );
    await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job1" }), env(db), "stranger@summit-roofing.example", vi.fn());
    expect(db.usage).toHaveLength(0);
  });

  // Tools are wrapped by a registration helper, not by middleware on tools/call, so calls the
  // SDK refuses before the tool runs stay out of the log.
  it("records each tool call once in either era, and nothing for a call the SDK refuses before the tool runs", async () => {
    const db = new MemoryDb();
    for (const build of [call, modernCall]) {
      await handleMcpRequest(build("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db), "reader@summit-roofing.example", okJob());
      await handleMcpRequest(build("jobnimbus_no_such_tool", {}), env(db), "reader@summit-roofing.example", vi.fn());
      await handleMcpRequest(build("jobnimbus_get_job", { jnid: 42 }), env(db), "reader@summit-roofing.example", vi.fn());
      await handleMcpRequest(build("jobnimbus_create_note", { note: "x", primary_id: "job1" }), env(db), "reader@summit-roofing.example", vi.fn());
    }
    expect(db.usage.map((row) => [row.tool, row.outcome])).toEqual([
      ["jobnimbus_get_job", "ok"],
      ["jobnimbus_get_job", "ok"],
    ]);
  });

  for (const failure of ["reject", "throw"] as const) {
    it(`never fails a read when the usage log is unavailable (${failure})`, async () => {
      const db = new MemoryDb();
      db.usageFailure = failure;
      const fetchMock = okJob();
      const response = await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db), "reader@summit-roofing.example", fetchMock);
      const body = await result(response);
      expect(body.isError).toBeFalsy();
      expect(body.content[0]!.text).toContain("Invented Job");
      // The job read plus one account settings read for its custom field labels.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  }

  it("never blocks a write when the usage log is unavailable; the write audit still records it", async () => {
    const db = new MemoryDb();
    db.usageFailure = "reject";
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ jnid: "note1", record_type_name: "Note", note: "invented text", primary: { id: "job1" } }), { status: 200 }),
    );
    const response = await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db), "ops@summit-roofing.example", fetchMock);
    expect((await result(response)).isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.audit).toEqual([expect.objectContaining({ action: "create_note", outcome: "ok" })]);
  });

  it("keeps the write audit fail-closed: no write is sent when audit_log fails, and the call is logged as an error", async () => {
    const db = new MemoryDb();
    db.failAudit = true;
    const fetchMock = vi.fn();
    const response = await handleMcpRequest(call("jobnimbus_deactivate_task", { jnid: "task1" }), env(db), "ops@summit-roofing.example", fetchMock);
    const body = await result(response);
    expect(body.isError).toBe(true);
    expect(body.content[0]!.text).toContain("audit log is unavailable");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.usage).toEqual([expect.objectContaining({ tool: "jobnimbus_deactivate_task", outcome: "error" })]);
    expect(JSON.stringify(db.usage)).not.toContain("task1");
  });

  it("hands the insert to waitUntil so the response does not wait for it", async () => {
    const db = new MemoryDb();
    db.usageFailure = "hang";
    const pending: Promise<unknown>[] = [];
    const response = await handleMcpRequest(
      call("jobnimbus_get_job", { jnid: "job-invented-1" }),
      env(db),
      "reader@summit-roofing.example",
      okJob(),
      (promise) => pending.push(promise),
    );
    expect((await result(response)).isError).toBeFalsy();
    expect(pending).toHaveLength(1);
    expect(db.usage).toHaveLength(0);
    db.releaseAll();
    await Promise.all(pending);
    expect(db.usage).toEqual([expect.objectContaining({ tool: "jobnimbus_get_job", outcome: "ok" })]);
  });

  it("a waitUntil promise never rejects, even when the insert fails", async () => {
    const db = new MemoryDb();
    db.usageFailure = "reject";
    const pending: Promise<unknown>[] = [];
    const record = toolUsageRecorder(db, "ops@summit-roofing.example", (promise) => pending.push(promise));
    expect(record({ tool: "t", startedAt: new Date(0), durationMs: 1, outcome: "ok", traceId: null })).toBeUndefined();
    await expect(Promise.all(pending)).resolves.toBeDefined();
  });
});

describe("tool registration helper", () => {
  const ALL_TOOLS = [...new Set([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS])];

  it("wraps every registered tool once, and each call runs with its own upstream request counter", async () => {
    // Captures what registerTools hands the SDK, without a server or any API call.
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const server = {
      registerTool: (name: string, _definition: unknown, handler: (...args: unknown[]) => unknown) => {
        expect(handlers.has(name), name).toBe(false);
        handlers.set(name, handler);
      },
    } as unknown as McpServer;
    const config = {
      jobNimbusApiKey: "unit-test-key",
      jobNimbusBaseUrl: "https://app.jobnimbus.com/api1",
      requestTimeoutMs: 1_000,
      maxResponseBytes: 16_384,
      maxPageSize: 100,
      permissionProfile: "ops",
      allowedTools: ALL_TOOLS,
      allowlistOverride: true,
    } as AppConfig;
    const seen: { tool: string; count: number }[] = [];
    // Counting one request inside the recorder reads 1 only inside a fresh counter for that call.
    const recorder = (usage: ToolUsage) => {
      countUpstreamRequest();
      seen.push({ tool: usage.tool, count: upstreamRequestCount() });
    };
    // An empty client and Podium stand-in: every tool fails or answers without any request.
    const registered = registerTools(server, {} as JobNimbusClient, config, { hasScope: () => true } as unknown as PodiumClient, recorder);

    expect([...handlers.keys()]).toEqual(registered);
    expect([...registered].sort()).toEqual([...ALL_TOOLS].sort());
    // All calls at once, so a shared counter would show counts above 1.
    await Promise.all([...handlers.values()].map((handler) => Promise.resolve(handler({}, {})).catch(() => undefined)));
    expect(seen.map((row) => row.tool).sort()).toEqual([...registered].sort());
    expect(seen.every((row) => row.count === 1)).toBe(true);
    expect(upstreamRequestCount()).toBe(0);
  });
});

describe("withToolUsage", () => {
  it("passes results through and measures duration from the given clock", async () => {
    const seen: ToolUsage[] = [];
    let clock = 1_000;
    const value = await withToolUsage("x_tool", (usage) => { seen.push(usage); }, async () => { clock += 250; return { ok: 1 }; }, () => clock);
    expect(value).toEqual({ ok: 1 });
    expect(seen).toEqual([{ tool: "x_tool", startedAt: new Date(1_000), durationMs: 250, outcome: "ok", traceId: null }]);
  });

  it("rethrows a thrown error unchanged and records it as error", async () => {
    const seen: ToolUsage[] = [];
    const boom = new Error("boom");
    await expect(withToolUsage("x_tool", (usage) => { seen.push(usage); }, () => { throw boom; })).rejects.toBe(boom);
    expect(seen.map((usage) => usage.outcome)).toEqual(["error"]);
  });

  it("ignores a recorder that throws or rejects", async () => {
    await expect(withToolUsage("x", () => { throw new Error("log down"); }, () => "value")).resolves.toBe("value");
    await expect(withToolUsage("x", async () => { throw new Error("log down"); }, () => ({ isError: true }))).resolves.toEqual({ isError: true });
  });

  it("does nothing without a recorder (the local stdio server)", async () => {
    const run = vi.fn(() => 42);
    await expect(withToolUsage("x", undefined, run)).resolves.toBe(42);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("trace id", () => {
  const noteFetch = () => vi.fn(async () =>
    new Response(JSON.stringify({ jnid: "note1", record_type_name: "Note", note: "invented text", primary: { id: "job1" } }), { status: 200 }));

  it("is null outside a tool call, a random UUID inside one, and stays with its own call across awaits", async () => {
    expect(currentTraceId()).toBeNull();
    const seen = await Promise.all([1, 2, 3].map((delay) => withTraceId(async () => {
      const first = currentTraceId();
      await new Promise((resolve) => setTimeout(resolve, delay));
      return [first, currentTraceId()];
    })));
    for (const [first, after] of seen) {
      expect(first).toMatch(UUID);
      expect(after).toBe(first);
    }
    expect(new Set(seen.map(([first]) => first)).size).toBe(3);
    expect(currentTraceId()).toBeNull();
  });

  it("writes the same trace id on the tool_usage row and the audit_log row of one write call, and never shows it in the answer", async () => {
    const db = new MemoryDb();
    const response = await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db), "ops@summit-roofing.example", noteFetch());
    const body = await result(response);
    expect(body.isError).toBeFalsy();
    expect(db.usage).toHaveLength(1);
    expect(db.audit).toEqual([expect.objectContaining({ action: "create_note", outcome: "ok" })]);
    const trace = db.usage[0]!.trace_id;
    expect(trace).toMatch(UUID);
    expect(db.audit[0]!.trace_id).toBe(trace);
    expect(JSON.stringify(body)).not.toContain(String(trace));
  });

  it("gives each call its own trace id, in either protocol era", async () => {
    const db = new MemoryDb();
    for (const build of [call, modernCall]) {
      await handleMcpRequest(build("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db), "ops@summit-roofing.example", okJob());
      await handleMcpRequest(build("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db), "ops@summit-roofing.example", noteFetch());
    }
    expect(db.usage.map((row) => row.tool)).toEqual(["jobnimbus_get_job", "jobnimbus_create_note", "jobnimbus_get_job", "jobnimbus_create_note"]);
    const traces = db.usage.map((row) => row.trace_id);
    for (const trace of traces) expect(trace).toMatch(UUID);
    expect(new Set(traces).size).toBe(4);
    // Each audit row belongs to its own write call.
    expect(db.audit.map((row) => row.trace_id)).toEqual([traces[1], traces[3]]);
  });

  it("keeps the trace id on the usage row of a write the audit refused (nothing sent)", async () => {
    const db = new MemoryDb();
    db.failAudit = true;
    const fetchMock = vi.fn();
    await handleMcpRequest(call("jobnimbus_deactivate_task", { jnid: "task1" }), env(db), "ops@summit-roofing.example", fetchMock);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.usage).toEqual([expect.objectContaining({ outcome: "error", trace_id: expect.stringMatching(UUID) })]);
  });

  it("writes one trace id on every audit row of one call, and null on a row written outside a call", async () => {
    const db = new MemoryDb();
    const config = { jobNimbusApiKey: "unit-test-key", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 16_384, maxPageSize: 100 } as AppConfig;
    const client = new AuditingJobNimbusClient(config, noteFetch(), db, "ops@summit-roofing.example");
    const trace = await withTraceId(async () => {
      await client.createNote({ note: "invented text", primaryId: "job1" });
      await client.createNote({ note: "invented text", primaryId: "job1" });
      return currentTraceId();
    });
    await client.createNote({ note: "invented text", primaryId: "job1" });
    expect(db.audit.map((row) => row.trace_id)).toEqual([trace, trace, null]);
  });

  it("runs every registered tool, the card's app-only tools included, with its own trace id", async () => {
    const ALL_TOOLS = [...new Set([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS])];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const server = { registerTool: (name: string, _definition: unknown, handler: (...args: unknown[]) => unknown) => { handlers.set(name, handler); } } as unknown as McpServer;
    const config = {
      jobNimbusApiKey: "unit-test-key", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 16_384, maxPageSize: 100,
      permissionProfile: "ops", allowedTools: ALL_TOOLS, allowlistOverride: true,
    } as AppConfig;
    const seen: ToolUsage[] = [];
    registerTools(server, {} as JobNimbusClient, config, { hasScope: () => true } as unknown as PodiumClient, (usage) => { seen.push(usage); });
    expect(handlers.has("podium_send_approved_message")).toBe(true);
    await Promise.all([...handlers.values()].map((handler) => Promise.resolve(handler({}, {})).catch(() => undefined)));
    expect(seen).toHaveLength(handlers.size);
    for (const usage of seen) expect(usage.traceId, usage.tool).toMatch(UUID);
    expect(new Set(seen.map((usage) => usage.traceId)).size).toBe(handlers.size);
  });
});
