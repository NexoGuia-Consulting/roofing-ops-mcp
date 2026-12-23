import { applyD1Migrations, env } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { handleMcpRequest } from "../../src/remote/mcp-handler.js";
import { SETTINGS } from "../support/settings-fixture.js";

const JOB = "job-1";
const TASK = "task-1";
const NOTE = "note-1";
const FILE = "file-1";
const PDF = (() => {
  const bytes = new Uint8Array(64);
  bytes.set(new TextEncoder().encode("%PDF-1.4\n"), 0);
  return bytes;
})();

let owner: string;
const settings = () => ({
  ...env, JOBNIMBUS_TIMEOUT_MS: "1000", JOBNIMBUS_API_KEY: "test-key-never-returned",
  USER_ROLES: JSON.stringify({ [owner]: "ops" }),
});
const audit = async () => (await env.AUDIT_DB.prepare("SELECT email, action, target_id, outcome FROM audit_log").all()).results;

beforeEach(async () => {
  owner = `ops-${crypto.randomUUID()}@summit-roofing.example`;
  await applyD1Migrations(env.AUDIT_DB, env.TEST_MIGRATIONS);
  await env.AUDIT_DB.prepare("DELETE FROM audit_log").run();
});

type Call = { method: string; path: string };
const job = { jnid: JOB, number: "101", name: "Test roof", record_type: 1, record_type_name: "Retail", status_name: "Lead", is_active: true };
const task = { jnid: TASK, title: "Inspect", date_start: 1_760_000_000, date_end: 0, owners: [], is_active: true, is_completed: false };
const note = { jnid: NOTE, record_type_name: "Note", is_active: true, is_editable: true, note: "Before" };
const file = { jnid: FILE, filename: "Open permit.pdf", content_type: "application/pdf", size: PDF.length, record_type_name: "Permit", is_private: false, is_active: true, date_created: 1_760_000_000, primary: { id: JOB, type: "job" } };

function provider(onWrite?: (call: Call) => Promise<void>) {
  const calls: Call[] = [];
  let savedNote = note.note;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const path = url.hostname === "files.jobnimbus.com" ? url.pathname : url.pathname.replace("/api1/", "");
    const call = { method, path };
    calls.push(call);
    if (onWrite && method !== "GET") await onWrite(call);
    if (url.hostname === "files.jobnimbus.com") {
      if (onWrite) await onWrite(call);
      return new Response(PDF, { headers: { "Content-Length": String(PDF.length) } });
    }
    if (method === "GET" && path === "account/settings") return Response.json(SETTINGS);
    if (method === "GET" && path === "account/users") return Response.json({ users: [{ id: "user-1", first_name: "Jane", last_name: "Doe", is_active: true }] });
    if (method === "GET" && path === `jobs/${JOB}`) return Response.json(job);
    if (method === "GET" && path === `tasks/${TASK}`) return Response.json(task);
    if (method === "GET" && path === `activities/${NOTE}`) return Response.json({ ...note, note: savedNote });
    if (method === "GET" && path === "files") return Response.json({ count: 1, files: [file] });
    if (method === "GET" && path === `files/${FILE}`) {
      if (onWrite) await onWrite(call);
      return new Response(null, { status: 302, headers: { Location: `https://files.jobnimbus.com/${FILE}?Signature=invented` } });
    }
    if (method === "POST" && path === "tasks") return Response.json({ jnid: "task-new", title: "Inspect", date_start: 1_760_000_000, record_type_name: "Task" });
    if (method === "PUT" && path === `tasks/${TASK}`) return Response.json({ ...task, title: "Updated" });
    if (method === "POST" && path === "activities") return Response.json({ jnid: "note-new", record_type_name: "Note", note: "After", primary: { id: JOB } });
    if (method === "PUT" && path === `activities/${NOTE}`) {
      savedNote = "After";
      return Response.json({ ...note, note: savedNote });
    }
    if (method === "PUT" && path === `jobs/${JOB}`) return Response.json({ ...job, status_name: "Inspection Scheduled" });
    throw new Error(`Unexpected ${method} ${url.hostname}${url.pathname}`);
  };
  const count = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path).length;
  return { fetchMock, calls, count };
}

async function call(fetchMock: typeof fetch, name: string, args: Record<string, unknown>) {
  const request = new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const response = await handleMcpRequest(request, settings(), owner, fetchMock);
  const { result } = await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>();
  return result;
}

const operations = [
  {
    action: "create_task", tool: "jobnimbus_create_task",
    args: { title: "Inspect", date_start: "2026-11-20", record_type_name: "Task", related_id: JOB },
    write: { method: "POST", path: "tasks" },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "update_task", tool: "jobnimbus_update_task",
    args: { jnid: TASK, title: "Updated" },
    write: { method: "PUT", path: `tasks/${TASK}` },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "deactivate_task", tool: "jobnimbus_deactivate_task",
    args: { jnid: TASK },
    write: { method: "PUT", path: `tasks/${TASK}` },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "create_note", tool: "jobnimbus_create_note",
    args: { note: "After", primary_id: JOB },
    write: { method: "POST", path: "activities" },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "update_note", tool: "jobnimbus_update_note",
    args: { jnid: NOTE, note: "After" },
    write: { method: "PUT", path: `activities/${NOTE}` },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "update_job_status", tool: "jobnimbus_update_job_status",
    args: { jnid: JOB, status_name: "Inspection Scheduled" },
    write: { method: "PUT", path: `jobs/${JOB}` },
    blocked: "The write was not sent because the audit log is unavailable.",
  },
  {
    action: "download_file", tool: "jobnimbus_get_job_file",
    args: { job_jnid: JOB, file_jnid: FILE },
    write: { method: "GET", path: `files/${FILE}` },
    blocked: "The file was not downloaded because the audit log is unavailable.",
  },
] as const;

it.each(operations)("blocks $action when the pending INSERT changes no rows", async (op) => {
  const p = provider();
  await env.AUDIT_DB.prepare("CREATE TRIGGER refuse BEFORE INSERT ON audit_log BEGIN SELECT RAISE(IGNORE); END").run();
  try {
    const result = await call(p.fetchMock, op.tool, op.args);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(op.blocked);
    expect(p.count(op.write.method, op.write.path)).toBe(0);
    expect(await audit()).toEqual([]);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
});

it.each(operations)("blocks $action when the pending INSERT throws", async (op) => {
  const p = provider();
  await env.AUDIT_DB.prepare("CREATE TRIGGER refuse BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'private storage detail'); END").run();
  try {
    const result = await call(p.fetchMock, op.tool, op.args);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(op.blocked);
    expect(result.content[0]!.text).not.toContain("private storage detail");
    expect(p.count(op.write.method, op.write.path)).toBe(0);
    expect(await audit()).toEqual([]);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
});

it.each(operations)("records one pending $action row before the provider write and one ok row after", async (op) => {
  const pending: unknown[] = [];
  const p = provider(async (seen) => {
    if (seen.method === op.write.method && seen.path === op.write.path) pending.push(await audit());
  });
  const result = await call(p.fetchMock, op.tool, op.args);
  expect(result.isError).toBeFalsy();
  expect(p.count(op.write.method, op.write.path)).toBe(1);
  expect(pending).toEqual([[{ email: owner, action: op.action, target_id: expect.any(String), outcome: "pending" }]]);
  expect(await audit()).toEqual([{ email: owner, action: op.action, target_id: expect.any(String), outcome: "ok" }]);
});

it.each(operations)("keeps the original $action result when the finalizing UPDATE fails", async (op) => {
  const p = provider();
  await env.AUDIT_DB.prepare("CREATE TRIGGER refuse BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'offline'); END").run();
  try {
    const result = await call(p.fetchMock, op.tool, op.args);
    expect(result.isError).toBeFalsy();
    expect(p.count(op.write.method, op.write.path)).toBe(1);
    expect(await audit()).toEqual([{ email: owner, action: op.action, target_id: expect.any(String), outcome: "pending" }]);
  } finally {
    await env.AUDIT_DB.prepare("DROP TRIGGER refuse").run();
  }
});
