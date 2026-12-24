import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { officeDateTime, taskDateToUnix, withLocalDates } from "../src/jobnimbus/office-time.js";
import { OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { createServer } from "../src/server.js";
import { SETTINGS } from "./support/settings-fixture.js";

let keyCounter = 0;
// A fresh API key per client keeps the shared owner-name cache isolated between tests.
const freshConfig = (): AppConfig => loadConfig({ JOBNIMBUS_API_KEY: `task-test-secret-${++keyCounter}` });
const opsConfig = (): AppConfig => ({ ...freshConfig(), permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] });
const utc = (...parts: [number, number, number, number, number]) => Date.UTC(...parts) / 1000;

const directory = { users: [
  { id: "user-1", first_name: "Jane", last_name: "Doe", is_active: true },
  { id: "user-2", first_name: "Sam", last_name: "Roe", is_active: true },
  { id: "user-old", first_name: "Former", last_name: "Staff", is_active: false },
] };
const existingTask = { jnid: "task-1", title: "Inspect", date_start: utc(2026, 10, 20, 14, 0), date_end: utc(2026, 10, 20, 15, 0), owners: [{ id: "user-old" }], is_active: true, is_completed: false };

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
/** Routes by method + path; a POST/PUT echoes the sent body unless `echo` overrides it. */
function fixture(options: { echo?: (body: Record<string, unknown>) => unknown; task?: unknown } = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, body });
    if (method === "GET" && path === "account/users") return new Response(JSON.stringify(directory));
    if (method === "GET" && path === "account/settings") return new Response(JSON.stringify(SETTINGS));
    if (method === "GET" && path === "tasks/task-1") return new Response(JSON.stringify(options.task ?? existingTask));
    if (method === "POST" && path === "tasks") return new Response(JSON.stringify(options.echo ? options.echo(body!) : { jnid: "task-new", ...body }));
    if (method === "PUT" && path === "tasks/task-1") return new Response(JSON.stringify(options.echo ? options.echo(body!) : { ...existingTask, ...body }));
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return { fetchMock, calls, writes: () => calls.filter((c) => c.method !== "GET") };
}

describe("task date forms", () => {
  it.each([
    ["2026-11-20", utc(2026, 10, 20, 5, 0)],
    ["2026-11-20T09:30", utc(2026, 10, 20, 14, 30)],
    ["2026-11-20 09:30", utc(2026, 10, 20, 14, 30)],
    ["2026-07-15T09:30", utc(2026, 6, 15, 13, 30)],
    ["2026-11-20T09:30:00-05:00", utc(2026, 10, 20, 14, 30)],
    ["2026-11-20T14:30:00.000Z", utc(2026, 10, 20, 14, 30)],
    [1_763_650_800, 1_763_650_800],
  ] as const)("reads %s", (input, expected) => {
    expect(taskDateToUnix(input, "date_start")).toBe(expected);
  });

  it("rejects milliseconds, impossible dates and other formats", () => {
    expect(() => taskDateToUnix(1_763_650_800_000, "date_start")).toThrow("milliseconds");
    expect(() => taskDateToUnix("2026-02-30", "date_start")).toThrow("does not exist");
    expect(() => taskDateToUnix("2026-11-20T25:00", "date_end")).toThrow("date_end");
    expect(() => taskDateToUnix("11/20/2026", "date_start")).toThrow("YYYY-MM-DD");
  });

  it("handles the March daylight-saving start: the skipped hour is rejected", () => {
    expect(taskDateToUnix("2026-03-08T01:30", "date_start")).toBe(utc(2026, 2, 8, 6, 30));
    expect(() => taskDateToUnix("2026-03-08T02:30", "date_start")).toThrow("daylight saving");
    expect(taskDateToUnix("2026-03-08T03:30", "date_start")).toBe(utc(2026, 2, 8, 7, 30));
    expect(taskDateToUnix("2026-03-08", "date_start")).toBe(utc(2026, 2, 8, 5, 0));
  });

  it("handles the November daylight-saving end: the repeated hour is read as daylight time", () => {
    expect(taskDateToUnix("2026-11-01", "date_start")).toBe(utc(2026, 10, 1, 4, 0));
    expect(taskDateToUnix("2026-11-01T01:30", "date_start")).toBe(utc(2026, 10, 1, 5, 30));
    expect(taskDateToUnix("2026-11-01T01:30-05:00", "date_start")).toBe(utc(2026, 10, 1, 6, 30));
    expect(taskDateToUnix("2026-11-01T02:30", "date_start")).toBe(utc(2026, 10, 1, 7, 30));
  });

  it("shows Unix dates in office time with the zone, around both changes", () => {
    expect(officeDateTime(utc(2026, 10, 1, 5, 30))).toBe("2026-11-01 01:30 EDT");
    expect(officeDateTime(utc(2026, 10, 1, 6, 30))).toBe("2026-11-01 01:30 EST");
    expect(officeDateTime(utc(2026, 2, 8, 7, 30))).toBe("2026-03-08 03:30 EDT");
    expect(officeDateTime(utc(2026, 10, 20, 5, 0))).toBe("2026-11-20 00:00 EST");
    expect(officeDateTime(0)).toBeNull();
    expect(officeDateTime(null)).toBeNull();
  });

  it("shows the all-day date of an all-day record, not the evening before", () => {
    const midnight = utc(2026, 10, 20, 0, 0);
    expect(withLocalDates({ all_day: true, all_day_start_date: "11/20/2026", all_day_end_date: "11/20/2026", date_start: midnight, date_end: midnight, date_created: midnight }))
      .toMatchObject({ date_start_local: "2026-11-20", date_end_local: "2026-11-20", date_created_local: "2026-11-19 19:00 EST" });
  });

  it("adds *_local siblings at any depth without touching other fields", () => {
    const value = withLocalDates({ date_start: utc(2026, 10, 20, 14, 30), date_end: 0, title: "x", date_basis: "task.date_start", nested: [{ date_created: null, date_updated_local: "kept", date_updated: 5_000_000_000_000 }] });
    expect(value).toEqual({ date_start: utc(2026, 10, 20, 14, 30), date_start_local: "2026-11-20 09:30 EST", date_end: 0, date_end_local: null, title: "x", date_basis: "task.date_start", nested: [{ date_created: null, date_created_local: null, date_updated_local: "kept", date_updated: 5_000_000_000_000 }] });
  });
});

describe("jobnimbus_create_task", () => {
  it("converts dates, checks owners, then POSTs once with owners and description", async () => {
    const { fetchMock, writes } = fixture();
    const result = await new JobNimbusClient(freshConfig(), fetchMock).createTask({ title: "Inspect", dateStart: "2026-11-20T09:30", dateEnd: "2026-11-20T10:30", recordTypeName: "Appointment", relatedId: "job-1", ownerIds: ["user-1"], description: "Bring the ladder" });
    expect(writes()).toEqual([{ method: "POST", path: "tasks", body: { title: "Inspect", date_start: utc(2026, 10, 20, 14, 30), date_end: utc(2026, 10, 20, 15, 30), record_type_name: "Appointment", related: [{ id: "job-1" }], description: "Bring the ladder", owners: [{ id: "user-1" }] } }]);
    expect(result.warnings).toEqual([]);
    expect(result.description).toBe("Bring the ladder");
    expect(result.owners).toEqual([{ id: "user-1", name: "Jane Doe", is_active: true }]);
  });

  it("accepts Unix seconds and sends no directory read without owners", async () => {
    const { fetchMock, calls } = fixture();
    await new JobNimbusClient(freshConfig(), fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET account/settings", "POST tasks"]);
    expect(calls[1]!.body).toEqual({ title: "Call", date_start: 1_763_650_800, record_type_name: "Task" });
  });

  it.each([
    [{ ownerIds: ["user-missing"] }, "not a JobNimbus account user"],
    [{ ownerIds: ["user-old"] }, "inactive"],
    [{ ownerIds: ["user-1", "user-1"] }, "same user twice"],
    [{ ownerIds: [] }, "1 to 10"],
    [{ ownerIds: ["../users"] }, "Invalid JobNimbus record ID"],
    [{ dateEnd: "2026-11-20T08:00" }, "date_end is before date_start"],
    [{ description: "" }, "Invalid description"],
    [{ description: "x".repeat(4001) }, "Invalid description"],
  ])("rejects %o before any write", async (extra, message) => {
    const { fetchMock, writes } = fixture();
    await expect(new JobNimbusClient(freshConfig(), fetchMock).createTask({ title: "Inspect", dateStart: "2026-11-20T09:30", recordTypeName: "Task", ...extra })).rejects.toThrow(message);
    expect(writes()).toEqual([]);
  });

  it("allows date_end 0 (no end)", async () => {
    const { fetchMock, writes } = fixture();
    await new JobNimbusClient(freshConfig(), fetchMock).createTask({ title: "Inspect", dateStart: "2026-11-20", dateEnd: 0, recordTypeName: "Task" });
    expect(writes()[0]!.body).toMatchObject({ date_end: 0 });
  });

  it("warns, without retrying, when JobNimbus does not echo the owner or description", async () => {
    const { fetchMock, writes } = fixture({ echo: (body) => ({ jnid: "task-new", title: body.title, date_start: body.date_start, owners: [{ id: "user-2" }] }) });
    const result = await new JobNimbusClient(freshConfig(), fetchMock).createTask({ title: "Inspect", dateStart: "2026-11-20", recordTypeName: "Task", ownerIds: ["user-1"], description: "Notes" });
    expect(writes()).toHaveLength(1);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings[0]).toContain("did not confirm the owner(s) user-1");
    expect(result.warnings[0]).toContain("Do not create the task again");
    expect(result.warnings[1]).toContain("also lists owner(s) user-2");
    expect(result.warnings[2]).toContain("did not confirm the description");
  });
});

describe("jobnimbus_update_task", () => {
  it("reads the current start when only date_end changes, and rejects an end before it", async () => {
    const { fetchMock, calls, writes } = fixture();
    await expect(new JobNimbusClient(freshConfig(), fetchMock).updateTask({ jnid: "task-1", dateEnd: "2026-11-20T08:00" })).rejects.toThrow("before date_start");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET tasks/task-1"]);
    expect(writes()).toEqual([]);
  });

  it("rejects a range given in full without reading anything", async () => {
    const { fetchMock, calls } = fixture();
    await expect(new JobNimbusClient(freshConfig(), fetchMock).updateTask({ jnid: "task-1", dateStart: "2026-11-21", dateEnd: "2026-11-20" })).rejects.toThrow("before date_start");
    expect(calls).toEqual([]);
  });

  it("lets a current inactive owner stay, adds an active one, and sends one PUT", async () => {
    const { fetchMock, writes } = fixture();
    const result = await new JobNimbusClient(freshConfig(), fetchMock).updateTask({ jnid: "task-1", ownerIds: ["user-old", "user-1"], description: "" });
    expect(writes()).toEqual([{ method: "PUT", path: "tasks/task-1", body: { description: "", owners: [{ id: "user-old" }, { id: "user-1" }] } }]);
    expect(result.warnings).toEqual([]);
  });

  it("rejects an inactive user who is not already an owner", async () => {
    const { fetchMock, writes } = fixture({ task: { ...existingTask, owners: [{ id: "user-1" }] } });
    await expect(new JobNimbusClient(freshConfig(), fetchMock).updateTask({ jnid: "task-1", ownerIds: ["user-old"] })).rejects.toThrow("inactive");
    expect(writes()).toEqual([]);
  });

  it("blocks the write when the current task cannot be verified", async () => {
    const { fetchMock, writes } = fixture({ task: { jnid: "other" } });
    await expect(new JobNimbusClient(freshConfig(), fetchMock).updateTask({ jnid: "task-1", dateStart: "2026-11-22" })).rejects.toThrow("could not be read");
    expect(writes()).toEqual([]);
  });
});

describe("task write audit", () => {
  function memoryStore() {
    const rows: unknown[][] = [];
    const store: AuditStore = { prepare: (query) => ({ bind: (...values) => ({ run: async () => { if (query.startsWith("INSERT")) rows.push(values); return { success: true, meta: { changes: 1 } }; }, first: async () => null }) }) };
    return { store, actions: () => rows.map((r) => [r[3], r[4]]) };
  }

  it("records create_task and update_task for the validated writes", async () => {
    const { fetchMock } = fixture();
    const audit = memoryStore();
    const client = new AuditingJobNimbusClient(freshConfig(), fetchMock, audit.store, "tester@example.test");
    await client.createTask({ title: "Inspect", dateStart: "2026-11-20", recordTypeName: "Task", relatedId: "job-1", ownerIds: ["user-1"] });
    await client.updateTask({ jnid: "task-1", dateStart: "2026-11-20T09:00" });
    expect(audit.actions()).toEqual([["create_task", "job-1"], ["update_task", "task-1"]]);
  });

  it("records nothing when validation stops the write", async () => {
    const { fetchMock, writes } = fixture();
    const audit = memoryStore();
    const client = new AuditingJobNimbusClient(freshConfig(), fetchMock, audit.store, "tester@example.test");
    await expect(client.createTask({ title: "Inspect", dateStart: "2026-11-20", recordTypeName: "Task", ownerIds: ["user-missing"] })).rejects.toThrow();
    expect(audit.actions()).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it("does not send the write when the audit log is unavailable", async () => {
    const { fetchMock, writes } = fixture();
    const store: AuditStore = { prepare: () => ({ bind: () => ({ run: async () => { throw new Error("db down"); }, first: async () => { throw new Error("db down"); } }) }) };
    await expect(new AuditingJobNimbusClient(freshConfig(), fetchMock, store, "tester@example.test").updateTask({ jnid: "task-1", title: "New" })).rejects.toThrow("audit log is unavailable");
    expect(writes()).toEqual([]);
  });
});

describe("task tools over MCP", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(fetchMock: typeof fetch) {
    const server = createServer(opsConfig(), fetchMock);
    const client = new Client({ name: "task-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }
  const text = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text) as Record<string, unknown>;

  it("creates with a plain date and returns readable local dates and warnings", async () => {
    const { fetchMock } = fixture();
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_create_task", arguments: { title: "Inspect", date_start: "2026-11-20T09:30", record_type_name: "Task", owner_ids: ["user-1"], description: "Bring the ladder" } });
    expect(result.isError).toBeFalsy();
    const body = text(result);
    expect(body).toMatchObject({ date_start: utc(2026, 10, 20, 14, 30), date_start_local: "2026-11-20 09:30 EST", description: "Bring the ladder", description_truncated: false, warnings: [] });
  });

  it("rejects milliseconds at the schema, before any request", async () => {
    const { fetchMock } = fixture();
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_create_task", arguments: { title: "Inspect", date_start: 1_763_650_800_000, record_type_name: "Task" } });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns an invalid owner as an error with no write", async () => {
    const { fetchMock, writes } = fixture();
    const client = await connect(fetchMock);
    const result = await client.callTool({ name: "jobnimbus_update_task", arguments: { jnid: "task-1", owner_ids: ["user-missing"] } });
    expect(result.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it("jobnimbus_get_task returns a bounded description, flagged when shortened", async () => {
    const long = "d".repeat(2500);
    const { fetchMock } = fixture({ task: { ...existingTask, description: long } });
    const client = await connect(fetchMock);
    const body = text(await client.callTool({ name: "jobnimbus_get_task", arguments: { jnid: "task-1" } }));
    expect(body.description).toBe("d".repeat(2000));
    expect(body.description_truncated).toBe(true);
    expect(body.date_start_local).toBe("2026-11-20 09:00 EST");
  });

  it("task tool descriptions stay within the length limit, and create_task takes owners and a description", async () => {
    const { fetchMock } = fixture();
    const client = await connect(fetchMock);
    const { tools } = await client.listTools();
    for (const tool of tools.filter((t) => t.name.includes("_task"))) {
      expect(tool.description!.length).toBeLessThanOrEqual(1024);
    }
    const create = tools.find((t) => t.name === "jobnimbus_create_task")!;
    expect(JSON.stringify(create.inputSchema)).toContain("owner_ids");
    expect(JSON.stringify(create.inputSchema)).toContain("description");
  });
});
