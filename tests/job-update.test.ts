import { MemoryConfirmations } from "./support/memory-confirmations.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { BUSINESS_PROFILE } from "../src/business/profile.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { clearSharedSettingsCaches } from "../src/jobnimbus/settings.js";
import { unconfirmedFields } from "../src/jobnimbus/job-update.js";
import { FINANCE_READ_TOOLS, OPS_WRITE_TOOLS, READONLY_TOOLS } from "../src/mcp/permissions.js";
import { AuditingJobNimbusClient, type AuditStore } from "../src/remote/audit.js";
import { createServer } from "../src/server.js";

// Invented data only.
const config: AppConfig = loadConfig({ JOBNIMBUS_API_KEY: "job-update-test-secret" });

const baseJob = {
  jnid: "job-1", number: "1001", name: "12 Test Lane", record_type_name: "Retail", status_name: "Lead", is_active: true,
  sales_rep: "rep-old", sales_rep_name: "Olga Old", source: 1, source_name: "Website", description: "Old text",
  owners: [{ id: "rep-old" }, { id: "pm-1" }],
};
const settings = {
  workflows: [],
  sources: [
    { JobSourceId: 1, SourceName: "Website", IsActive: true },
    { JobSourceId: 2, SourceName: "Door Knocking", IsActive: true },
    { JobSourceId: 3, SourceName: "Old Mailer", IsActive: false },
  ],
};
const users = {
  users: [
    { id: "rep-old", first_name: "Olga", last_name: "Old", is_active: true },
    { id: "rep-new", first_name: "Nina", last_name: "New", is_active: true },
    { id: "pm-1", first_name: "Pat", last_name: "Manager", is_active: true },
    { id: "gone-1", first_name: "Gil", last_name: "Gone", is_active: false },
  ],
};

type Call = { method: string; path: string; body: Record<string, unknown> | undefined };
type Options = {
  job?: Record<string, unknown>;
  jobAfterPut?: (saved: Record<string, unknown>) => unknown;
  readBackStatus?: number;
  settingsStatus?: number;
  usersStatus?: number;
  putStatus?: number;
};

function provider(options: Options = {}) {
  const calls: Call[] = [];
  let job: Record<string, unknown> = { ...(options.job ?? baseJob) };
  let putDone = false;
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.replace("/api1/", "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ method, path, body });
    if (method === "GET" && path === "account/settings") return new Response(JSON.stringify(settings), { status: options.settingsStatus ?? 200 });
    if (method === "GET" && path === "account/users") return new Response(JSON.stringify(users), { status: options.usersStatus ?? 200 });
    if (method === "GET" && path === "jobs/job-1") {
      if (putDone && options.readBackStatus) return new Response("{}", { status: options.readBackStatus });
      const shown = putDone && options.jobAfterPut ? options.jobAfterPut(job) : job;
      return new Response(JSON.stringify(shown));
    }
    if (method === "PUT" && path === "jobs/job-1") {
      if (options.putStatus) return new Response("{}", { status: options.putStatus });
      putDone = true;
      job = { ...job, ...body };
      return new Response(JSON.stringify(job));
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  return {
    fetchMock, calls,
    writes: () => calls.filter((c) => c.method !== "GET"),
    setJob: (next: Record<string, unknown>) => { job = next; },
  };
}

class MemoryAudit implements AuditStore {
  private confirmations = new MemoryConfirmations();
  rows: Record<string, unknown>[] = [];
  prepare(query: string) {
    return {
      bind: (...values: unknown[]) => ({
        first: async () => null,
        run: async () => {
          if (query.includes("jobnimbus_confirmations")) return this.confirmations.run(query, values);
          if (query.startsWith("INSERT")) this.rows.push({ id: values[0], action: values[3], target_id: values[4], outcome: "pending" });
          else Object.assign(this.rows.find((row) => row.id === values[3]) ?? {}, { outcome: values[1] });
          return { success: true, meta: { changes: 1 } };
        },
      }),
    };
  }
}

beforeEach(() => clearSharedSettingsCaches());

/** Draft, then confirm with its draft_id. */
async function draftAndConfirm(client: JobNimbusClient, input: Record<string, unknown>) {
  const draft = await client.updateJob({ jnid: "job-1", ...input }) as { draft_id: string };
  return client.updateJob({ jnid: "job-1", ...input, confirm: true, draft_id: draft.draft_id });
}

describe("jobnimbus_update_job draft", () => {
  it("shows a rep change with the owners swapped and sends nothing", async () => {
    const { fetchMock, writes } = provider();
    const result = await new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", sales_rep_id: "rep-new" });
    expect(writes()).toHaveLength(0);
    expect(result).toMatchObject({
      status: "draft_not_sent",
      job: { jnid: "job-1", number: "1001", workflow: "Retail", status: "Lead" },
      changes: [{ field: "sales_rep", from: { id: "rep-old", name: "Olga Old" }, to: { id: "rep-new", name: "Nina New" } }],
      owners_before: [{ id: "rep-old", name: "Olga Old" }, { id: "pm-1", name: "Pat Manager" }],
      owners_after: [{ id: "pm-1", name: "Pat Manager" }, { id: "rep-new", name: "Nina New" }],
    });
    expect((result as { draft_id: string }).draft_id).toMatch(/^d[0-9a-f]{8}_[0-9a-f]{32}$/);
    // Pinned: the content fingerprint of this draft must not change.
    expect((result as { draft_id: string }).draft_id.slice(0, 9)).toBe("d91da906e");
  });

  it("adds the new rep to owners when the old rep was not an owner, and does not duplicate one already there", async () => {
    const notOwner = provider({ job: { ...baseJob, owners: [{ id: "pm-1" }] } });
    const a = await new JobNimbusClient(config, notOwner.fetchMock).updateJob({ jnid: "job-1", sales_rep_id: "rep-new" }) as Record<string, unknown>;
    expect(a.owners_after).toEqual([{ id: "pm-1", name: "Pat Manager" }, { id: "rep-new", name: "Nina New" }]);
    const already = provider({ job: { ...baseJob, owners: [{ id: "rep-old" }, { id: "rep-new" }] } });
    const b = await new JobNimbusClient(config, already.fetchMock).updateJob({ jnid: "job-1", sales_rep_id: "rep-new" }) as Record<string, unknown>;
    expect(b.owners_after).toEqual([{ id: "rep-new", name: "Nina New" }]);
    const none = provider({ job: { ...baseJob, sales_rep: null, sales_rep_name: null, owners: null } });
    const c = await new JobNimbusClient(config, none.fetchMock).updateJob({ jnid: "job-1", sales_rep_id: "rep-new" }) as Record<string, unknown>;
    expect(c).toMatchObject({ changes: [{ field: "sales_rep", from: null }], owners_after: [{ id: "rep-new" }] });
  });

  it("matches the lead source loosely and shows old and new description", async () => {
    const { fetchMock } = provider();
    const result = await new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", source_name: "door-knocking", description: "New text" });
    expect(result).toMatchObject({
      status: "draft_not_sent",
      changes: [{ field: "source", from: "Website", to: "Door Knocking" }, { field: "description", from: "Old text", to: "New text" }],
    });
  });

  it("appends after a blank line, or uses the text alone when the description is empty", async () => {
    const a = await new JobNimbusClient(config, provider().fetchMock).updateJob({ jnid: "job-1", description: "Added", description_mode: "append" });
    expect((a as { changes: Array<{ to: unknown }> }).changes[0]!.to).toBe("Old text\n\nAdded");
    const empty = provider({ job: { ...baseJob, description: null } });
    const b = await new JobNimbusClient(config, empty.fetchMock).updateJob({ jnid: "job-1", description: "Added", description_mode: "append" });
    expect((b as { changes: Array<{ from: unknown; to: unknown }> }).changes[0]).toEqual({ field: "description", from: "", to: "Added" });
  });

  it("clears the description with an empty string", async () => {
    const result = await new JobNimbusClient(config, provider().fetchMock).updateJob({ jnid: "job-1", description: "" });
    expect(result).toMatchObject({ changes: [{ field: "description", from: "Old text", to: "" }] });
  });

  it("returns unchanged with no write when every field already has the value", async () => {
    const { fetchMock, writes } = provider();
    const result = await new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", sales_rep_id: "rep-old", source_name: "website", description: "Old text", confirm: true, draft_id: "d00000000" });
    expect(writes()).toHaveLength(0);
    expect(result).toMatchObject({ status: "unchanged", changes: [] });
    expect((result as { warnings: string[] }).warnings).toHaveLength(3);
  });

  it("leaves out a field already at the value and names it in warnings", async () => {
    const result = await new JobNimbusClient(config, provider().fetchMock).updateJob({ jnid: "job-1", source_name: "Website", description: "New" }) as Record<string, unknown>;
    expect(result.changes).toEqual([{ field: "description", from: "Old text", to: "New" }]);
    expect(String(result.warnings)).toContain("already");
  });
});

describe("jobnimbus_update_job blocks before any write", () => {
  it.each([
    ["an inactive rep", { sales_rep_id: "gone-1" }, "not an active JobNimbus user. Active users: Olga Old (rep-old), Nina New (rep-new), Pat Manager (pm-1)"],
    ["an unknown rep", { sales_rep_id: "nobody" }, "not an active JobNimbus user"],
    ["an inactive source", { source_name: "Old Mailer" }, "Lead sources: Website, Door Knocking. No write was sent"],
    ["an unknown source", { source_name: "Billboard" }, "Unknown or inactive lead source"],
    ["no field", {}, "Give at least one of"],
    ["append without text", { description: " ", description_mode: "append" }, "needs non-empty description text"],
    ["confirm without draft_id", { description: "x", confirm: true }, "needs the draft_id"],
    ["a clearing of the source", { source_name: "" }, "Invalid job update"],
    ["control characters", { description: "bad\u0000text" }, "Control characters"],
    ["an unknown field", { status_name: "Lead" }, "Invalid job update"],
  ] as const)("%s", async (_label, input, message) => {
    const { fetchMock, writes } = provider();
    await expect(new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", ...input } as never)).rejects.toThrow(message);
    expect(writes()).toHaveLength(0);
  });

  it.each([
    ["the job is inactive", { job: { ...baseJob, is_active: false } }, { description: "x" }, "inactive"],
    ["the job read is not the exact job", { job: { jnid: "other" } }, { description: "x" }, "exact job could not be read"],
    ["users cannot be read", { usersStatus: 500 }, { sales_rep_id: "rep-new" }, "users could not be read"],
    ["settings cannot be read", { settingsStatus: 500 }, { source_name: "Website" }, "settings could not be read"],
  ] as const)("when %s", async (_label, options, input, message) => {
    const { fetchMock, writes } = provider(options as Options);
    await expect(new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", ...input })).rejects.toThrow(message);
    expect(writes()).toHaveLength(0);
  });

  it("rejects an append that would pass the length limit", async () => {
    const { fetchMock, writes } = provider({ job: { ...baseJob, description: "a".repeat(3990) } });
    await expect(new JobNimbusClient(config, fetchMock).updateJob({ jnid: "job-1", description: "more than ten", description_mode: "append" })).rejects.toThrow("the limit is 4000");
    expect(writes()).toHaveLength(0);
  });

  it("blocks a confirm whose draft_id no longer matches, and returns the new draft", async () => {
    const p = provider();
    const client = new JobNimbusClient(config, p.fetchMock);
    const draft = await client.updateJob({ jnid: "job-1", description: "New text" }) as { draft_id: string };
    p.setJob({ ...baseJob, description: "Someone edited it" });
    const result = await client.updateJob({ jnid: "job-1", description: "New text", confirm: true, draft_id: draft.draft_id }) as Record<string, unknown>;
    expect(p.writes()).toHaveLength(0);
    expect(result).toMatchObject({ status: "blocked_changed_since_draft", changes: [{ from: "Someone edited it", to: "New text" }] });
    expect(result.draft_id).not.toBe(draft.draft_id);
  });

  it("blocks a confirm with different fields than the draft", async () => {
    const p = provider();
    const client = new JobNimbusClient(config, p.fetchMock);
    const draft = await client.updateJob({ jnid: "job-1", description: "New text" }) as { draft_id: string };
    const result = await client.updateJob({ jnid: "job-1", description: "Other text", confirm: true, draft_id: draft.draft_id });
    expect(p.writes()).toHaveLength(0);
    expect(result).toMatchObject({ status: "blocked_changed_since_draft" });
  });
});

describe("jobnimbus_update_job confirmed write", () => {
  it("sends one PUT with only the changed fields and verifies by read-back", async () => {
    const p = provider();
    const result = await draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { sales_rep_id: "rep-new", source_name: "Door Knocking", description: "New text" });
    expect(p.writes()).toEqual([{
      method: "PUT", path: "jobs/job-1",
      body: { sales_rep: "rep-new", owners: [{ id: "pm-1" }, { id: "rep-new" }], source: 2, source_name: "Door Knocking", description: "New text" },
    }]);
    expect(result).toMatchObject({ status: "updated", verified: true, warnings: [], owners_after: [{ id: "pm-1" }, { id: "rep-new" }] });
    // Draft read, confirm read, read-back: three job GETs.
    expect(p.calls.filter((c) => c.method === "GET" && c.path === "jobs/job-1")).toHaveLength(3);
  });

  it("sends only the description when only it changes", async () => {
    const p = provider();
    await draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { description: "" });
    expect(p.writes()[0]!.body).toEqual({ description: "" });
    expect(p.calls.some((c) => c.path === "account/users" || c.path === "account/settings")).toBe(false);
  });

  it("warns per field when the read-back does not show the change, without retrying", async () => {
    const p = provider({ jobAfterPut: (saved) => ({ ...saved, sales_rep: "rep-old", description: "Old text" }) });
    const result = await draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { sales_rep_id: "rep-new", description: "New text" }) as Record<string, unknown>;
    expect(p.writes()).toHaveLength(1);
    expect(result).toMatchObject({ status: "updated", verified: false });
    const text = String(result.warnings);
    expect(text).toContain("new sales rep");
    expect(text).toContain("new description");
    expect(text).toContain("do not repeat");
  });

  it("warns when the read-back fails", async () => {
    const p = provider({ readBackStatus: 500 });
    const result = await draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { description: "New text" }) as Record<string, unknown>;
    expect(p.writes()).toHaveLength(1);
    expect(result).toMatchObject({ status: "updated", verified: false });
    expect(String(result.warnings)).toContain("could not be read back");
  });

  it("reports an unconfirmed outcome when the PUT fails", async () => {
    const p = provider({ putStatus: 500 });
    await expect(draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { description: "New text" })).rejects.toMatchObject({ writeOutcomeUnknown: true });
    expect(p.writes()).toHaveLength(1);
  });

  it("reports a rejected PUT as nothing changed, with no read-back", async () => {
    const p = provider({ putStatus: 422 });
    const error = await draftAndConfirm(new JobNimbusClient(config, p.fetchMock), { description: "New text" }).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 422, writeOutcomeUnknown: false, writeRejected: true });
    expect(p.writes()).toHaveLength(1);
    expect(p.calls[p.calls.length - 1]!.method).toBe("PUT");
    expect(safeJobNimbusErrorMessage(error)).toContain("nothing was changed");
    expect(safeJobNimbusErrorMessage(error)).not.toMatch(/unconfirmed|do not repeat/);
  });

  it("compares owners as a set and accepts a read-back without the numeric source", () => {
    const sent = { sales_rep: "r", owners: [{ id: "a" }, { id: "r" }], source: 2, source_name: "X" };
    expect(unconfirmedFields(sent, { sales_rep: "r", owners: [{ id: "r" }, { id: "a" }], source_name: "X" })).toEqual([]);
    expect(unconfirmedFields(sent, { sales_rep: "r", owners: [{ id: "r" }], source: 2, source_name: "X" })).toEqual(["owners"]);
    expect(unconfirmedFields(sent, "not a job")).toEqual(["sales_rep", "owners", "source"]);
  });
});

describe("jobnimbus_update_job audit", () => {
  it("audits only the confirmed PUT", async () => {
    const audit = new MemoryAudit();
    const p = provider();
    const client = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    const draft = await client.updateJob({ jnid: "job-1", description: "New text" }) as { draft_id: string };
    await client.updateJob({ jnid: "job-1", description: "Old text" });
    await client.updateJob({ jnid: "job-1", description: "Other", confirm: true, draft_id: draft.draft_id });
    await expect(client.updateJob({ jnid: "job-1", source_name: "Nope" })).rejects.toThrow();
    expect(audit.rows).toHaveLength(0);
    await client.updateJob({ jnid: "job-1", description: "New text", confirm: true, draft_id: draft.draft_id });
    expect(audit.rows).toEqual([expect.objectContaining({ action: "update_job", target_id: "job-1", outcome: "ok" })]);
  });

  it("records an unconfirmed outcome when the PUT fails", async () => {
    const audit = new MemoryAudit();
    const p = provider({ putStatus: 502 });
    const client = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    await expect(draftAndConfirm(client, { description: "New text" })).rejects.toThrow();
    expect(audit.rows).toEqual([expect.objectContaining({ action: "update_job", outcome: "unconfirmed" })]);
  });

  it("records a failed outcome when JobNimbus rejects the PUT", async () => {
    const audit = new MemoryAudit();
    const p = provider({ putStatus: 400 });
    const client = new AuditingJobNimbusClient(config, p.fetchMock, audit, "ops@summit-roofing.example");
    await expect(draftAndConfirm(client, { description: "New text" })).rejects.toThrow();
    expect(audit.rows).toEqual([expect.objectContaining({ action: "update_job", outcome: "failed" })]);
  });
});

describe("jobnimbus_update_job over MCP", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(profileConfig: AppConfig, fetchMock: typeof fetch) {
    const server = createServer(profileConfig, fetchMock);
    const client = new Client({ name: "job-update-test", version: "1.0.0" });
    closeables.push(client, server);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    return client;
  }

  it("is registered on ops with a description under the hard limit, and absent on readonly", async () => {
    const ops = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS, ...FINANCE_READ_TOOLS] }, provider().fetchMock);
    const tool = (await ops.listTools()).tools.find((t) => t.name === "jobnimbus_update_job");
    expect(tool).toBeDefined();
    // The six custom fields make this description long: the spec allows up to the 1,024 hard limit.
    expect(tool!.description!.length).toBeLessThanOrEqual(1024);
    for (const field of BUSINESS_PROFILE.customFields.writableJob) expect(tool!.description).toContain(field.label);
    expect(tool!.description).toContain("YYYY-MM-DD");
    expect(tool!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    expect(ops.getInstructions()).toContain("jobnimbus_update_job");
    const readonly = await connect({ ...config, permissionProfile: "readonly", allowedTools: [...READONLY_TOOLS] }, provider().fetchMock);
    expect((await readonly.listTools()).tools.some((t) => t.name === "jobnimbus_update_job")).toBe(false);
  });

  it("returns the draft, then the update, and an error result on a bad name", async () => {
    const p = provider();
    const client = await connect({ ...config, permissionProfile: "ops", allowedTools: [...READONLY_TOOLS, ...OPS_WRITE_TOOLS] }, p.fetchMock);
    const parse = (r: Awaited<ReturnType<typeof client.callTool>>) => JSON.parse((r.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>;
    const draft = parse(await client.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "job-1", source_name: "Door Knocking" } }));
    expect(draft.status).toBe("draft_not_sent");
    const done = parse(await client.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "job-1", source_name: "Door Knocking", confirm: true, draft_id: draft.draft_id } }));
    expect(done).toMatchObject({ status: "updated", verified: true });
    const bad = await client.callTool({ name: "jobnimbus_update_job", arguments: { jnid: "job-1", source_name: "Billboard" } });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).toContain("Lead sources: Website, Door Knocking");
    expect(p.writes()).toHaveLength(1);
  });
});
