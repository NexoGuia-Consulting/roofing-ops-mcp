import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { cutoffToUnix } from "../src/jobnimbus/operational-reads.js";
import { UserDirectory, withOwnerNames } from "../src/jobnimbus/user-directory.js";
import { createServer } from "../src/server.js";

let keyCounter = 0;
// A fresh API key per test keeps the shared in-memory directory cache isolated.
const freshConfig = () => loadConfig({ JOBNIMBUS_API_KEY: `owner-test-secret-${++keyCounter}` });
let config = freshConfig();
beforeEach(() => { config = freshConfig(); });
const directory = { users: [
  { id: "user-1", first_name: "Jane", last_name: "Doe", is_active: true, email: "private@example.com" },
  { id: "user-old", first_name: "Former", last_name: "Staff", is_active: false },
] };
const job = { jnid: "job-1", number: "101", name: "Test roof", status_name: "Job Scheduled", primary: { id: "contact-1", name: "Client", type: "contact" }, owners: [{ id: "user-1" }], sales_rep: "user-1", sales_rep_name: "Jane Doe", date_updated: 100, is_active: true };
const task = { jnid: "task-1", title: "Repair", related: [{ id: "job-1" }], is_completed: false, is_active: true, date_start: 200, owners: [{ id: "user-old" }, { id: "user-unknown" }] };
function fixture(overrides: Record<string, unknown> = {}) {
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    const defaults: Record<string, unknown> = {
      "/api1/account/users": directory, "/api1/jobs/job-1": job, "/api1/jobs": { count: 1, results: [job] },
      "/api1/contacts/contact-1": { jnid: "contact-1", display_name: "Client" }, "/api1/activities": { count: 0, activity: [] },
      "/api1/tasks": { count: 1, results: [task] }, "/api1/tasks/task-1": task,
    };
    const value = Object.hasOwn(overrides, path) ? overrides[path] : defaults[path];
    if (value === undefined) throw new Error(`Unexpected URL ${path}`);
    if (value instanceof Response) return value;
    return new Response(JSON.stringify(value));
  });
}
const closeables: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
async function connect() {
  const server = createServer(config, fixture()); const client = new Client({ name: "owner-test", version: "1.0.0" }); closeables.push(client, server);
  const [a, b] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(b), client.connect(a)]); return client;
}
const usersCalls = (f: ReturnType<typeof fixture>) => f.mock.calls.filter(([url]) => new URL(String(url)).pathname === "/api1/account/users").length;

describe("owner names", () => {
  it("fills job and task owner names in job context, including inactive users", async () => {
    const fetchMock = fixture();
    const result = await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    expect(result.job.owners).toEqual([{ id: "user-1", name: "Jane Doe", is_active: true }]);
    expect(result.pending_tasks).toMatchObject({ status: "ok", results: [{ owners: [{ id: "user-old", name: "Former Staff", is_active: false }, { id: "user-unknown", name: null, is_active: null }] }] });
    expect(usersCalls(fetchMock)).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/private@example|owner-test-secret/);
  });

  it("reuses the cached directory across clients of the same account (one client per Worker request)", async () => {
    const fetchMock = fixture();
    await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    expect(usersCalls(fetchMock)).toBe(1);
    const other = fixture(); await new JobNimbusClient(freshConfig(), other).getJobContext({ jnid: "job-1" });
    expect(usersCalls(other)).toBe(1);
  });

  it("does not read the directory when every owner already has a name", async () => {
    const fetchMock = fixture({ "/api1/tasks": { count: 1, results: [{ ...task, owners: [{ id: "user-1", name: "Given" }] }] }, "/api1/jobs/job-1": { ...job, owners: [{ id: "user-1", name: "Given" }] } });
    const result = await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    expect(result.job.owners).toEqual([{ id: "user-1", name: "Given" }]);
    expect(usersCalls(fetchMock)).toBe(0);
  });

  it("keeps owner IDs and flags the lookup when the directory cannot be read", async () => {
    const fetchMock = fixture({ "/api1/account/users": new Response("nope", { status: 500 }) });
    const result = await new JobNimbusClient(config, fetchMock).getJobContext({ jnid: "job-1" });
    expect(result).toMatchObject({ owner_name_lookup: "unavailable", job: { owners: [{ id: "user-1", name: null }] } });
  });

  it("does not cache failures and refreshes after the TTL", async () => {
    let now = 0; const read = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValue(directory);
    const dir = new UserDirectory(() => now, 1000);
    expect(await dir.lookup(read)).toBeNull();
    expect((await dir.lookup(read))?.get("user-1")?.name).toBe("Jane Doe");
    now = 500; await dir.lookup(read); expect(read).toHaveBeenCalledTimes(2);
    now = 2000; await dir.lookup(read); expect(read).toHaveBeenCalledTimes(3);
  });

  it("names owners through the get_task and get_job tools", async () => {
    const client = await connect();
    for (const [name, args] of [["jobnimbus_get_task", { jnid: "task-1" }], ["jobnimbus_get_job", { jnid: "job-1" }]] as const) {
      const res = await client.callTool({ name, arguments: args });
      expect(res.isError).toBeFalsy();
      expect(JSON.stringify(res.content)).toMatch(/Former Staff|Jane Doe/);
    }
  });

  it("leaves values without owners untouched", async () => {
    const read = vi.fn();
    expect(await withOwnerNames({ a: 1 }, new UserDirectory(), read)).toEqual({ a: 1 });
    expect(read).not.toHaveBeenCalled();
  });
});

describe("cutoff dates", () => {
  it.each([
    ["2026-11-01", Date.UTC(2026, 10, 1, 4) / 1000],          // EDT (UTC-4) until Nov 1 2am
    ["2026-11-02", Date.UTC(2026, 10, 2, 5) / 1000],          // EST (UTC-5)
    ["2026-07-04", Date.UTC(2026, 6, 4, 4) / 1000],
    ["2026-01-15T14:30", Date.UTC(2026, 0, 15, 19, 30) / 1000],
    ["2026-01-15T14:30:00Z", Date.UTC(2026, 0, 15, 14, 30) / 1000],
    ["2026-01-15T14:30:00-05:00", Date.UTC(2026, 0, 15, 19, 30) / 1000],
  ])("converts %s", (input, expected) => { expect(cutoffToUnix(input)).toBe(expected); });

  it("passes Unix seconds through", () => { expect(cutoffToUnix(1790000000)).toBe(1790000000); });

  it.each(["2026-02-30", "2026-13-01", "11/01/2026", "2026-01-01T25:00", "tomorrow", ""])("rejects %s", (before) => {
    expect(() => cutoffToUnix(before)).toThrow(/Invalid/);
  });

});
