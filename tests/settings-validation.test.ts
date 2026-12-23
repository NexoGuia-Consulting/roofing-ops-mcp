import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { canonicalTaskType, matchJobStatuses, SettingsCache, taskTypesOf } from "../src/jobnimbus/settings.js";
import { OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { createServer } from "../src/server.js";
import { SETTINGS } from "./support/settings-fixture.js";

const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "settings-test-secret" });
const opsConfig: AppConfig = { ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] };

const retailJob = { jnid: "job-1", record_type: 1, record_type_name: "Retail", status_name: "Lead", is_active: true };

type Call = { method: string; path: string; search: URLSearchParams; body: Record<string, unknown> | undefined };
function provider(options: { settings?: unknown; settingsStatus?: number; job?: unknown; tasks?: unknown; echo?: (body: Record<string, unknown>) => unknown } = {}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, search: u.searchParams, body });
    if (method === "GET" && path === "account/settings") {
      return options.settingsStatus ? new Response("{}", { status: options.settingsStatus }) : new Response(JSON.stringify(options.settings ?? SETTINGS));
    }
    if (method === "GET" && path === "jobs/job-1") return new Response(JSON.stringify(options.job ?? retailJob));
    if (method === "GET" && path === "tasks") return new Response(JSON.stringify(options.tasks ?? { count: 0, results: [] }));
    if (method === "GET" && path === "tasks/task-1") return new Response(JSON.stringify({ jnid: "task-1", date_start: 100, date_end: 0, owners: [] }));
    if (method === "PUT" && path === "jobs/job-1") return new Response(JSON.stringify(options.echo ? options.echo(body!) : { ...retailJob, ...body }));
    if (method === "POST" && path === "tasks") return new Response(JSON.stringify(options.echo ? options.echo(body!) : { jnid: "task-new", ...body }));
    if (method === "PUT" && path === "tasks/task-1") return new Response(JSON.stringify({ jnid: "task-1", ...body }));
    throw new Error(`Unexpected ${method} ${path}`);
  });
  const count = (method: string, path: string) => calls.filter((c) => c.method === method && c.path === path).length;
  return { fetchMock, calls, count, writes: () => calls.filter((c) => c.method !== "GET") };
}

class MemoryAudit implements AuditStore {
  rows: Record<string, unknown>[] = [];
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

describe("account settings cache", () => {
  it("reuses one settings read across clients of the same account", async () => {
    const { fetchMock, count } = provider();
    await new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" });
    await new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" });
    expect(count("GET", "account/settings")).toBe(1);
  });

  it("keeps separate caches per API key", async () => {
    const { fetchMock, count } = provider();
    await new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" });
    await new JobNimbusClient({ ...config, jobNimbusApiKey: "another-account-key" }, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" });
    expect(count("GET", "account/settings")).toBe(2);
  });

  it("reads again after the TTL expires", async () => {
    let now = 1_000_000;
    const cache = new SettingsCache(() => now, 5 * 60_000);
    const load = vi.fn(async () => SETTINGS);
    await cache.get(load);
    now += 5 * 60_000 - 1;
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(1);
    now += 1;
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("shares one load already in flight between concurrent reads", async () => {
    const { fetchMock, count } = provider();
    const client = new JobNimbusClient({ ...config, jobNimbusApiKey: "concurrent-settings-key" }, fetchMock);
    await Promise.all([
      client.createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" }),
      client.createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" }),
    ]);
    expect(count("GET", "account/settings")).toBe(1);

    const cache = new SettingsCache();
    let release!: (value: unknown) => void;
    const load = vi.fn(() => new Promise<unknown>((resolve) => { release = resolve; }));
    const both = Promise.all([cache.get(load), cache.get(load)]);
    release(SETTINGS);
    expect(await both).toEqual([SETTINGS, SETTINGS]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failed in-flight load for the next read", async () => {
    const cache = new SettingsCache();
    let fail!: (error: Error) => void;
    const failing = vi.fn(() => new Promise<unknown>((_resolve, reject) => { fail = reject; }));
    const both = Promise.allSettled([cache.get(failing), cache.get(failing)]);
    fail(new Error("down"));
    expect((await both).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(failing).toHaveBeenCalledTimes(1);
    const good = vi.fn(async () => SETTINGS);
    expect(await cache.get(good)).toBe(SETTINGS);
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("never caches a failed or invalid read", async () => {
    const cache = new SettingsCache();
    const failing = vi.fn(async () => { throw new Error("down"); });
    await expect(cache.get(failing)).rejects.toThrow("down");
    const invalid = vi.fn(async () => ({ taskTypes: [] }));
    await expect(cache.get(invalid)).rejects.toThrow("no workflows");
    const good = vi.fn(async () => SETTINGS);
    expect(await cache.get(good)).toBe(SETTINGS);
    expect(await cache.get(good)).toBe(SETTINGS);
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe("update_job_status validation", () => {
  it("rejects an unknown status with the job workflow's statuses and sends no write", async () => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "Claim Filed" }))
      .rejects.toThrow(/not an active status of this job's "Retail" workflow\. Its statuses in order: Lead, Inspection Scheduled, Estimate Sent, Signed Contract, Materials Ordered, Job Scheduled, Job Completed, Invoiced, Paid in Full, Review Requested, Lost - Price, Lost - No Response, Do Not Contact, Cancelled\. No write was sent/);
    expect(writes()).toHaveLength(0);
  });

  it("rejects an inactive status", async () => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "Archived" })).rejects.toThrow("not an active status");
    expect(writes()).toHaveLength(0);
  });

  it("sends the canonical status name and returns previous and new status", async () => {
    const { fetchMock, writes } = provider();
    const result = await new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "  JOB SCHEDULED " });
    expect(writes()).toEqual([expect.objectContaining({ method: "PUT", path: "jobs/job-1", body: { status_name: "Job Scheduled" } })]);
    expect(result).toMatchObject({ status: "updated", workflow: "Retail", previous_status: "Lead", new_status: "Job Scheduled", warnings: [], job: { jnid: "job-1" } });
  });

  it("finds the workflow by name when the job has no numeric record_type", async () => {
    const { fetchMock, writes } = provider({ job: { ...retailJob, record_type: undefined, record_type_name: "insurance" } });
    await new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "claim filed" });
    expect(writes()[0]!.body).toEqual({ status_name: "Claim Filed" });
  });

  it("does not write when the job is already in that status", async () => {
    const { fetchMock, writes } = provider();
    const result = await new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "lead" });
    expect(writes()).toHaveLength(0);
    expect(result).toMatchObject({ status: "unchanged", previous_status: "Lead", new_status: "Lead" });
    expect(result.warnings.join(" ")).toContain("No write was sent");
  });

  it("warns when the response does not echo the new status", async () => {
    const { fetchMock } = provider({ echo: () => ({ jnid: "job-1", status_name: "Lead" }) });
    const result = await new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "Job Scheduled" });
    expect(result.warnings.join(" ")).toContain("did not confirm");
  });

  it.each([
    ["the job cannot be verified", { job: { jnid: "other" } }, "exact job could not be read"],
    ["the workflow is unknown", { job: { ...retailJob, record_type: 99, record_type_name: "Gone" } }, "workflow was not found"],
    ["settings cannot be read", { settingsStatus: 500 }, "settings could not be read"],
  ] as const)("blocks the write when %s", async (_label, options, message) => {
    const { fetchMock, writes } = provider(options);
    await expect(new JobNimbusClient(config, fetchMock).updateJobStatus({ jnid: "job-1", statusName: "Job Scheduled" })).rejects.toThrow(message);
    expect(writes()).toHaveLength(0);
  });

  it("refuses an inactive (deleted) job with no write and no audit row", async () => {
    const audit = new MemoryAudit();
    const { fetchMock, writes } = provider({ job: { ...retailJob, is_active: false } });
    await expect(new AuditingJobNimbusClient(config, fetchMock, audit, "ops@summit-roofing.example").updateJobStatus({ jnid: "job-1", statusName: "Closed" }))
      .rejects.toThrow("the job is inactive (deleted) in JobNimbus. No write was sent.");
    expect(writes()).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it("audits only the validated PUT", async () => {
    const audit = new MemoryAudit();
    const { fetchMock } = provider();
    const client = new AuditingJobNimbusClient(config, fetchMock, audit, "ops@summit-roofing.example");
    await expect(client.updateJobStatus({ jnid: "job-1", statusName: "Typo" })).rejects.toThrow("not an active status");
    await client.updateJobStatus({ jnid: "job-1", statusName: "Lead" });
    expect(audit.rows).toHaveLength(0);
    await client.updateJobStatus({ jnid: "job-1", statusName: "Cancelled" });
    expect(audit.rows).toEqual([expect.objectContaining({ action: "update_job_status", target_id: "job-1", outcome: "ok" })]);
  });
});

describe("task type validation", () => {
  it("rejects a misspelled type with the active type names and sends no write", async () => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Apointment" }))
      .rejects.toThrow(/"Apointment" is not a task type of this JobNimbus account\. Active task types: Task, Appointment, Inspection, Follow-Up Call, Site Visit\. No write was sent/);
    expect(writes()).toHaveLength(0);
  });

  it("rejects an inactive type", async () => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "legacy task" })).rejects.toThrow(/inactive task type.*Active task types: Task, Appointment, Inspection, Follow-Up Call, Site Visit/);
    expect(writes()).toHaveLength(0);
  });

  it("sends the canonical type name on create and update", async () => {
    const { fetchMock, writes } = provider();
    const client = new JobNimbusClient(config, fetchMock);
    await client.createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "follow up call" });
    await client.updateTask({ jnid: "task-1", recordTypeName: "APPOINTMENT" });
    expect(writes().map((w) => w.body?.record_type_name)).toEqual(["Follow-Up Call", "Appointment"]);
  });

  it("rejects an unknown type on update without any write", async () => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).updateTask({ jnid: "task-1", recordTypeName: "Meeting" })).rejects.toThrow("Active task types");
    expect(writes()).toHaveLength(0);
  });

  it("does not read settings for an update that leaves the type alone", async () => {
    const { fetchMock, count } = provider();
    await new JobNimbusClient(config, fetchMock).updateTask({ jnid: "task-1", title: "New title" });
    expect(count("GET", "account/settings")).toBe(0);
  });

  it.each([
    ["settings cannot be read", { settingsStatus: 503 }, "Task types could not be read"],
    ["settings have no task types", { settings: { workflows: [] } }, "did not include task types"],
  ] as const)("blocks the write when %s", async (_label, options, message) => {
    const { fetchMock, writes } = provider(options);
    await expect(new JobNimbusClient(config, fetchMock).createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Task" })).rejects.toThrow(message);
    expect(writes()).toHaveLength(0);
  });

  it("audits no create_task row when the type is rejected", async () => {
    const audit = new MemoryAudit();
    const { fetchMock } = provider();
    await expect(new AuditingJobNimbusClient(config, fetchMock, audit, "ops@summit-roofing.example").createTask({ title: "Call", dateStart: 1_763_650_800, recordTypeName: "Nope" })).rejects.toThrow();
    expect(audit.rows).toHaveLength(0);
  });

  it("parses task types and statuses from settings", () => {
    expect(taskTypesOf(SETTINGS).map((t) => [t.name, t.is_active])).toEqual([["Task", true], ["Appointment", true], ["Inspection", true], ["Follow-Up Call", true], ["Site Visit", true], ["Legacy Task", false]]);
    expect(canonicalTaskType(SETTINGS, "task")).toBe("Task");
    expect(matchJobStatuses(SETTINGS, ["closed"]).matches).toEqual([{ input: "closed", names: ["Closed"], workflows: ["Storm Response"] }]);
  });
});

describe("MCP tool text and answers", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(fetchMock: typeof fetch) {
    const server = createServer(opsConfig, fetchMock);
    const client = new Client({ name: "settings-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("tells agents that names are validated and how to retry", async () => {
    const client = await connect(provider().fetchMock);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const status = byName.get("jobnimbus_update_job_status")!;
    expect(status.description).not.toContain("no settings lookup");
    expect(status.description).toContain("previous_status");
    for (const name of ["jobnimbus_create_task", "jobnimbus_update_task"]) {
      const tool = byName.get(name)!;
      expect(tool.description).toContain("task type of this account");
      expect(JSON.stringify(tool.inputSchema)).toContain("returns an error listing the valid names");
    }
    expect(JSON.stringify(byName.get("jobnimbus_create_task")!.inputSchema)).toContain("Omit the field when there is no description");
    for (const name of ["jobnimbus_update_job_status", "jobnimbus_create_task", "jobnimbus_update_task"]) expect(byName.get(name)!.description!.length).toBeLessThanOrEqual(1024);
    expect(client.getInstructions()).toContain("task type names are checked");
  });

  it("returns a guided error for a bad task type and the status change for a good status", async () => {
    const { fetchMock, writes } = provider();
    const client = await connect(fetchMock);
    const bad = await client.callTool({ name: "jobnimbus_create_task", arguments: { title: "Call", date_start: "2026-11-20T09:30", record_type_name: "Apointment" } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain("Active task types: Task, Appointment, Inspection, Follow-Up Call, Site Visit");
    const good = await client.callTool({ name: "jobnimbus_update_job_status", arguments: { jnid: "job-1", status_name: "job scheduled" } });
    expect(good.isError).not.toBe(true);
    expect(JSON.parse((good.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ status: "updated", previous_status: "Lead", new_status: "Job Scheduled" });
    expect(writes()).toHaveLength(1);
  });
});
