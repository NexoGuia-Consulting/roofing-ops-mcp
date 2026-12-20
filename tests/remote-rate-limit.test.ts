import { MemoryConfirmations } from "./support/memory-confirmations.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../src/config.js";
import type { JobNimbusClient } from "../src/jobnimbus/client.js";
import {
  APP_ONLY_TOOLS, FINANCE_READ_TOOLS, limitBucket, OPS_WRITE_TOOLS, PERSON_LIMITS_PER_MINUTE, PODIUM_READ_TOOLS, PODIUM_WRITE_TOOLS,
  READONLY_TOOLS, TOOL_LIMIT_RULES, type LimitBucket,
} from "../src/mcp/permissions.js";
import { countingRegistrar, registerTools } from "../src/mcp/register-tools.js";
import type { PodiumClient } from "../src/podium/client.js";
import { limitRefusal, personLimiter, type RateLimitBinding } from "../src/rate-limit.js";
import { RATE_LIMITED_ACTION, type AuditStore } from "../src/remote/audit.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import type { ToolUsage } from "../src/tool-usage.js";
import { insertedRow } from "./support/audit-insert.js";

/**
 * Per-person limits: each tool call counts in one bucket before it runs, and a
 * refused call never reaches its handler, so nothing is sent to JobNimbus or Podium. The bindings
 * here are fakes with the same counting rule as a Workers Rate Limiting binding; the real bindings
 * of wrangler.jsonc are checked in tests/workers/rate-limit.test.ts.
 */

const ALL_TOOLS = [...new Set([...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS, ...PODIUM_READ_TOOLS, ...PODIUM_WRITE_TOOLS])];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROLES = JSON.stringify({ "reader@summit-roofing.example": "readonly", "ops@summit-roofing.example": "ops" });

/** Counts calls per key in one window, as a binding does: a call over `max` is refused and not counted. */
class FakeBinding implements RateLimitBinding {
  counts = new Map<string, number>();
  keys: string[] = [];
  failure: "none" | "throw" | "reject" | "odd" = "none";
  constructor(readonly max: number) {}
  limit({ key }: { key: string }): Promise<{ success: boolean }> {
    this.keys.push(key);
    if (this.failure === "throw") throw new Error("binding down");
    if (this.failure === "reject") return Promise.reject(new Error("binding down"));
    if (this.failure === "odd") return Promise.resolve(undefined as unknown as { success: boolean });
    const count = this.counts.get(key) ?? 0;
    if (count >= this.max) return Promise.resolve({ success: false });
    this.counts.set(key, count + 1);
    return Promise.resolve({ success: true });
  }
  /** Fills the window of `key` up to the limit, as earlier calls this minute would. */
  fill(key: string) {
    this.counts.set(key, this.max);
  }
}

function bindings() {
  return {
    read: new FakeBinding(PERSON_LIMITS_PER_MINUTE.read),
    write: new FakeBinding(PERSON_LIMITS_PER_MINUTE.write),
    text: new FakeBinding(PERSON_LIMITS_PER_MINUTE.text),
  };
}

type Row = Record<string, unknown>;

/** In-memory D1 for audit_log and tool_usage; INSERT columns read by name. */
class MemoryDb implements AuditStore {
  private confirmations = new MemoryConfirmations();
  audit: Row[] = [];
  usage: Row[] = [];
  failAudit = false;
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) {
            const { table, row } = insertedRow(query, values);
            if (table === "tool_usage") this.usage.push(row);
            else {
              if (this.failAudit) throw new Error("d1 down");
              this.audit.push(row);
            }
          } else {
            Object.assign(this.audit.find((row) => row.id === values[3]) ?? {}, { finished_at: values[0], outcome: values[1] });
          }
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

function env(db: MemoryDb, limits: ReturnType<typeof bindings> | undefined): McpHandlerEnv {
  return {
    JOBNIMBUS_API_KEY: "test-key-never-returned",
    USER_ROLES: ROLES,
    AUDIT_DB: db,
    ...(limits ? { READ_LIMITER: limits.read, WRITE_LIMITER: limits.write, TEXT_LIMITER: limits.text } : {}),
  };
}

function call(name: string, args: Record<string, unknown>): Request {
  return new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
}

async function result(response: Response) {
  return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

const okJob = () => vi.fn(async () => new Response(JSON.stringify({ jnid: "job-invented-1", name: "Invented Job" }), { status: 200 }));
const okNote = () => vi.fn(async () =>
  new Response(JSON.stringify({ jnid: "note1", record_type_name: "Note", note: "invented text", primary: { id: "job1" } }), { status: 200 }));

const opsConfig = {
  jobNimbusApiKey: "unit-test-key", jobNimbusBaseUrl: "https://app.jobnimbus.com/api1", requestTimeoutMs: 1_000, maxResponseBytes: 16_384, maxPageSize: 100,
  permissionProfile: "ops", allowedTools: ALL_TOOLS, allowlistOverride: true,
} as AppConfig;

/** Captures what a registrar hands the SDK. */
function capture() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const server = { registerTool: (name: string, _definition: unknown, handler: (...args: unknown[]) => unknown) => { handlers.set(name, handler); } } as unknown as McpServer;
  return { server, handlers };
}

describe("per-person limits: the bucket of each tool", () => {
  it("places every tool of every profile in one bucket rule, and no unknown name", () => {
    expect(Object.keys(TOOL_LIMIT_RULES).sort()).toEqual([...ALL_TOOLS].sort());
  });

  it("gives every tool the server registers a bucket, the card's app-only tools included", () => {
    const { server, handlers } = capture();
    const registered = registerTools(server, {} as JobNimbusClient, opsConfig, { hasScope: () => true } as unknown as PodiumClient);
    expect(registered.length).toBe(handlers.size);
    for (const name of APP_ONLY_TOOLS) expect(registered).toContain(name);
    for (const name of registered) expect(Object.hasOwn(TOOL_LIMIT_RULES, name), name).toBe(true);
  });

  it("counts the write and send tools, and only those, outside the read bucket", () => {
    const fixed = Object.entries(TOOL_LIMIT_RULES).filter(([, rule]) => rule !== "read").map(([name, rule]) => `${name}:${rule}`).sort();
    expect(fixed).toEqual([
      "jobnimbus_create_contact:write_on_confirm",
      "jobnimbus_create_job:write_on_confirm",
      "jobnimbus_create_note:write",
      "jobnimbus_create_task:write",
      "jobnimbus_create_work_order:write_on_confirm",
      "jobnimbus_deactivate_task:write",
      "jobnimbus_update_job:write_on_confirm",
      "jobnimbus_update_job_status:write",
      "jobnimbus_update_note:write",
      "jobnimbus_update_task:write",
      "podium_create_appointment:write",
      "podium_create_contact:write_on_confirm",
      "podium_create_conversation_note:write",
      "podium_send_approved_message:text",
      "podium_send_message:text_on_confirm",
      "podium_update_contact:write_on_confirm",
    ]);
  });

  it("counts a draft as a read and its confirm as a write or a text; previews and the card's status and cancel are reads", () => {
    for (const tool of ["jobnimbus_create_contact", "jobnimbus_create_job", "jobnimbus_update_job", "jobnimbus_create_work_order", "podium_create_contact", "podium_update_contact"]) {
      expect(limitBucket(tool, {}), tool).toBe("read");
      expect(limitBucket(tool, { confirm: false }), tool).toBe("read");
      expect(limitBucket(tool, { confirm: "true" }), tool).toBe("read");
      expect(limitBucket(tool, { confirm: true, draft_id: "d00000000" }), tool).toBe("write");
    }
    expect(limitBucket("podium_send_message", { body: "x" })).toBe("read");
    expect(limitBucket("podium_send_message", { confirm: true, draft_id: "pd_x" })).toBe("text");
    expect(limitBucket("podium_send_approved_message", { draft_id: "pd_x" })).toBe("text");
    for (const tool of ["podium_preview_message", "podium_message_draft_status", "podium_cancel_message_draft"]) {
      expect(limitBucket(tool, { confirm: true, draft_id: "pd_x" }), tool).toBe("read");
    }
    // A direct write counts as a write whatever its arguments.
    expect(limitBucket("jobnimbus_create_note", { confirm: false })).toBe("write");
    // A name outside the table, even one an object inherits, counts as a read.
    for (const name of ["no_such_tool", "constructor", "__proto__", "toString"]) expect(limitBucket(name, {}), name).toBe("read");
  });
});

describe("per-person limits: counting before the tool runs", () => {
  /** One registered tool per bucket, each with a handler that counts its runs. */
  function limitedTools(limits = bindings(), key = "ops@summit-roofing.example") {
    const { server, handlers } = capture();
    const usage: ToolUsage[] = [];
    const tools = countingRegistrar(server, (row) => { usage.push(row); }, [], personLimiter(limits, key));
    const runs = { jobnimbus_get_job: 0, jobnimbus_create_note: 0, podium_send_approved_message: 0 } as Record<string, number>;
    for (const name of Object.keys(runs)) {
      tools.registerTool(name, {} as never, (async () => { runs[name]! += 1; return { content: [{ type: "text", text: "ran" }] }; }) as never);
    }
    return { handlers, runs, usage, limits };
  }

  const cases: [LimitBucket, string, number][] = [
    ["read", "jobnimbus_get_job", 300],
    ["write", "jobnimbus_create_note", 20],
    ["text", "podium_send_approved_message", 5],
  ];
  for (const [bucket, tool, limit] of cases) {
    it(`refuses ${bucket} call number ${limit + 1} in one minute without running the tool, and logs it as an error`, async () => {
      expect(PERSON_LIMITS_PER_MINUTE[bucket]).toBe(limit);
      const { handlers, runs, usage } = limitedTools();
      const handler = handlers.get(tool)!;
      for (let index = 0; index < limit; index += 1) {
        const answer = (await handler({ draft_id: "pd_invented" }, {})) as { isError?: boolean };
        expect(answer.isError, `call ${index + 1}`).toBeFalsy();
      }
      expect(runs[tool]).toBe(limit);
      const refused = (await handler({ draft_id: "pd_invented" }, {})) as { isError?: boolean; content: { text: string }[] };
      expect(refused.isError).toBe(true);
      expect(refused.content[0]!.text).toContain(`at most ${limit} `);
      expect(refused.content[0]!.text).toContain(`(the ${bucket} limit)`);
      expect(runs[tool]).toBe(limit);
      expect(usage.map((row) => row.outcome)).toEqual([...Array<string>(limit).fill("ok"), "error"]);
      expect(usage.at(-1)!.traceId).toMatch(UUID);
    });
  }

  it("counts each bucket on its own binding: a full write bucket refuses no read and no text", async () => {
    const limits = bindings();
    limits.write.fill("ops@summit-roofing.example");
    const { handlers, runs } = limitedTools(limits);
    await handlers.get("jobnimbus_get_job")!({}, {});
    await handlers.get("podium_send_approved_message")!({ draft_id: "pd_invented" }, {});
    await handlers.get("jobnimbus_create_note")!({}, {});
    expect(runs).toEqual({ jobnimbus_get_job: 1, jobnimbus_create_note: 0, podium_send_approved_message: 1 });
    expect(limits.read.keys).toEqual(["ops@summit-roofing.example"]);
    expect(limits.text.keys).toEqual(["ops@summit-roofing.example"]);
    expect(limits.write.keys).toEqual(["ops@summit-roofing.example"]);
  });

  it("counts each person apart: one person's full bucket does not refuse another's", async () => {
    const limits = bindings();
    limits.write.fill("ops@summit-roofing.example");
    const first = limitedTools(limits, "ops@summit-roofing.example");
    const second = limitedTools(limits, "other@summit-roofing.example");
    await first.handlers.get("jobnimbus_create_note")!({}, {});
    await second.handlers.get("jobnimbus_create_note")!({}, {});
    expect(first.runs.jobnimbus_create_note).toBe(0);
    expect(second.runs.jobnimbus_create_note).toBe(1);
  });

  for (const failure of ["throw", "reject", "odd"] as const) {
    it(`lets the call run when the binding fails (${failure}): fail open, nothing extra logged`, async () => {
      const limits = bindings();
      limits.write.failure = failure;
      let refusals = 0;
      const { server, handlers } = capture();
      const usage: ToolUsage[] = [];
      const tools = countingRegistrar(server, (row) => { usage.push(row); }, [], personLimiter(limits, "ops@summit-roofing.example", async () => { refusals += 1; }));
      const run = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
      tools.registerTool("jobnimbus_create_note", {} as never, run as never);
      expect(await handlers.get("jobnimbus_create_note")!({}, {})).toEqual({ content: [{ type: "text", text: "ran" }] });
      expect(run).toHaveBeenCalledTimes(1);
      expect(refusals).toBe(0);
      expect(usage.map((row) => [row.tool, row.outcome])).toEqual([["jobnimbus_create_note", "ok"]]);
    });
  }

  it("lets the call run when its bucket has no binding, or the limiter itself throws", async () => {
    const { server, handlers } = capture();
    const run = vi.fn(async () => ({ content: [] }));
    const none = countingRegistrar(server, undefined, [], personLimiter({}, "ops@summit-roofing.example"));
    none.registerTool("jobnimbus_create_note", {} as never, run as never);
    await handlers.get("jobnimbus_create_note")!({}, {});
    const broken = countingRegistrar(server, undefined, [], async () => { throw new Error("limiter down"); });
    broken.registerTool("jobnimbus_get_job", {} as never, run as never);
    await handlers.get("jobnimbus_get_job")!({}, {});
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("still refuses when the refusal's audit row cannot be written", async () => {
    const limits = bindings();
    limits.text.fill("ops@summit-roofing.example");
    const { server, handlers } = capture();
    const run = vi.fn();
    const tools = countingRegistrar(server, undefined, [], personLimiter(limits, "ops@summit-roofing.example", async () => { throw new Error("d1 down"); }));
    tools.registerTool("podium_send_approved_message", {} as never, run as never);
    const answer = (await handlers.get("podium_send_approved_message")!({ draft_id: "pd_invented" }, {})) as { isError?: boolean };
    expect(answer.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
  });

  it("says which limit, its number, that nothing was sent or changed, and to wait instead of retrying in a loop", () => {
    expect(limitRefusal("read", "jobnimbus_get_job", {}).content[0]!.text).toBe(
      "Per-person limit reached: at most 300 tool calls that read per minute for each person (the read limit). This call did not run, so nothing was sent or changed. Wait about a minute before trying again, and do not retry in a loop.",
    );
    expect(limitRefusal("write", "jobnimbus_create_note", {}).content[0]!.text).toMatch(/^Per-person limit reached: at most 20 writes to JobNimbus or Podium per minute .*did not run, so nothing was sent or changed\. Wait about a minute/);
    // A refused confirm says its draft is still good; the card gets the "not sent" state it shows.
    const confirm = limitRefusal("text", "podium_send_message", { confirm: true, draft_id: "pd_x" });
    expect(confirm.content[0]!.text).toContain("at most 5 Podium texts or emails to customers per minute");
    expect(confirm.content[0]!.text).toContain("The draft was not used: it can still be confirmed until it expires.");
    expect(confirm.structuredContent).toBeUndefined();
    const card = limitRefusal("text", "podium_send_approved_message", { draft_id: "pd_x" });
    expect(card.content[0]!.text).toContain("The draft was not used");
    expect(card.structuredContent).toEqual({ status: "not_sent", note: card.content[0]!.text });
    expect(limitRefusal("write", "jobnimbus_create_note", {}).content[0]!.text).not.toContain("draft");
  });
});

describe("per-person limits through the remote MCP handler", () => {
  it("refuses a write over the limit before any request: an error, a usage row and a rate_limited audit row with one trace id", async () => {
    const db = new MemoryDb();
    const limits = bindings();
    limits.write.fill("ops@summit-roofing.example");
    const fetchMock = okNote();
    const body = await result(await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db, limits), "OPS@Summit-Roofing.example", fetchMock));
    expect(body.isError).toBe(true);
    expect(body.content[0]!.text).toMatch(/^Per-person limit reached: at most 20 writes/);
    expect(fetchMock).not.toHaveBeenCalled();
    // Keyed by the verified email in lower case.
    expect(limits.write.keys).toEqual(["ops@summit-roofing.example"]);
    expect(limits.read.keys).toEqual([]);
    expect(db.usage).toEqual([expect.objectContaining({ tool: "jobnimbus_create_note", email: "ops@summit-roofing.example", outcome: "error" })]);
    const trace = db.usage[0]!.trace_id;
    expect(trace).toMatch(UUID);
    expect(db.audit).toEqual([{
      id: expect.stringMatching(UUID), started_at: expect.any(String), finished_at: expect.any(String), email: "ops@summit-roofing.example",
      action: RATE_LIMITED_ACTION, outcome: "failed", detail: "write", trace_id: trace,
    }]);
    expect(RATE_LIMITED_ACTION).toBe("rate_limited");
    // Never the arguments, and never the trace id in the answer.
    expect(JSON.stringify(db.audit)).not.toContain("invented text");
    expect(JSON.stringify(body)).not.toContain(String(trace));
  });

  it("refuses a read over the limit on the readonly profile too, before any request", async () => {
    const db = new MemoryDb();
    const limits = bindings();
    limits.read.fill("reader@summit-roofing.example");
    const fetchMock = okJob();
    const body = await result(await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db, limits), "reader@summit-roofing.example", fetchMock));
    expect(body.isError).toBe(true);
    expect(body.content[0]!.text).toContain("at most 300 tool calls that read per minute");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.audit).toEqual([expect.objectContaining({ action: "rate_limited", detail: "read", trace_id: db.usage[0]!.trace_id })]);
  });

  it("counts every call that runs, and writes nothing extra while under the limits", async () => {
    const db = new MemoryDb();
    const limits = bindings();
    await handleMcpRequest(call("jobnimbus_get_job", { jnid: "job-invented-1" }), env(db, limits), "ops@summit-roofing.example", okJob());
    await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db, limits), "ops@summit-roofing.example", okNote());
    expect(limits.read.counts.get("ops@summit-roofing.example")).toBe(1);
    expect(limits.write.counts.get("ops@summit-roofing.example")).toBe(1);
    expect(limits.text.keys).toEqual([]);
    expect(db.audit.map((row) => [row.action, row.outcome])).toEqual([["create_note", "ok"]]);
    expect(db.usage.map((row) => row.outcome)).toEqual(["ok", "ok"]);
  });

  it("counts a draft as a read and its confirm as a write", async () => {
    const db = new MemoryDb();
    const limits = bindings();
    limits.write.fill("ops@summit-roofing.example");
    const draft = await result(await handleMcpRequest(call("jobnimbus_create_contact", { first_name: "Invented", last_name: "Person" }), env(db, limits), "ops@summit-roofing.example", vi.fn(async () => new Response("{}", { status: 500 }))));
    expect(draft.content[0]!.text).not.toContain("Per-person limit");
    expect(limits.read.keys).toEqual(["ops@summit-roofing.example"]);
    const fetchMock = vi.fn();
    const confirm = await result(await handleMcpRequest(call("jobnimbus_create_contact", { first_name: "Invented", last_name: "Person", confirm: true, draft_id: "d00000000" }), env(db, limits), "ops@summit-roofing.example", fetchMock));
    expect(confirm.isError).toBe(true);
    expect(confirm.content[0]!.text).toContain("at most 20 writes");
    expect(confirm.content[0]!.text).toContain("The draft was not used");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(limits.write.keys).toEqual(["ops@summit-roofing.example"]);
  });

  it("refuses a call when the audit row of the refusal fails, and still sends nothing", async () => {
    const db = new MemoryDb();
    db.failAudit = true;
    const limits = bindings();
    limits.write.fill("ops@summit-roofing.example");
    const fetchMock = okNote();
    const body = await result(await handleMcpRequest(call("jobnimbus_deactivate_task", { jnid: "task1" }), env(db, limits), "ops@summit-roofing.example", fetchMock));
    expect(body.isError).toBe(true);
    expect(body.content[0]!.text).toContain("Per-person limit reached");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(db.usage).toEqual([expect.objectContaining({ outcome: "error" })]);
  });

  it("serves every call without the bindings (fail open), with no extra row", async () => {
    const db = new MemoryDb();
    const fetchMock = okNote();
    const body = await result(await handleMcpRequest(call("jobnimbus_create_note", { note: "invented text", primary_id: "job1" }), env(db, undefined), "ops@summit-roofing.example", fetchMock));
    expect(body.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(db.audit.map((row) => row.action)).toEqual(["create_note"]);
  });

  it("does not count requests that are not tool calls, or calls the SDK refuses before the tool runs", async () => {
    const db = new MemoryDb();
    const limits = bindings();
    await handleMcpRequest(new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }), env(db, limits), "ops@summit-roofing.example", vi.fn());
    await handleMcpRequest(call("jobnimbus_no_such_tool", {}), env(db, limits), "ops@summit-roofing.example", vi.fn());
    await handleMcpRequest(call("jobnimbus_get_job", { jnid: 42 }), env(db, limits), "ops@summit-roofing.example", vi.fn());
    expect([...limits.read.keys, ...limits.write.keys, ...limits.text.keys]).toEqual([]);
  });
});
