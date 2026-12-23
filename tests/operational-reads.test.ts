import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { resolvePermissions } from "../src/mcp/permissions.js";
import { createServer } from "../src/server.js";
import { SETTINGS } from "./support/settings-fixture.js";
const config = loadConfig({ JOBNIMBUS_API_KEY: "operations-test-secret" });
const job = { jnid: "job-1", number: "101", name: "Test roof", status_name: "Job Scheduled", primary: { id: "contact-1", name: "Client", email: "private@example.com" }, date_updated: 100, is_active: true, address_line1: "1 Test St" };
const file = { jnid: "file-1", filename: "Roof.pdf", content_type: "application/pdf", size: 1234, record_type: 1, record_type_name: "Document", is_active: true, is_private: false, date_created: 100, primary: { id: "job-1" }, secret: "hidden", url: "https://example.com/private", data: "hidden" };
const task = { jnid: "task-1", title: "Repair", is_active: true, is_completed: false, date_start: 200, date_end: 0, related: [{ id: "job-1", type: "job" }], owners: [{ id: "user-1", name: "Supervisor", email: "private@example.com" }] };
const directory = { users: [{ id: "user-1", first_name: "Jane", last_name: "Doe", is_active: true, email: "private@example.com", profile: { admin: true } }, { id: "user-2", first_name: "Former", last_name: "User", is_active: false }], date_updated: 100 };
function fixture(overrides: Record<string, unknown> = {}) {
  return vi.fn<typeof fetch>().mockImplementation(async (url) => {
    const path = new URL(String(url)).pathname;
    const defaults: Record<string, unknown> = { "/api1/account/settings": SETTINGS, "/api1/account/users": directory, "/api1/jobs/job-1": job, "/api1/files": { count: 1, files: [file] }, "/api1/jobs": { count: 1, results: [job] }, "/api1/tasks": { count: 1, results: [task] } };
    if (!Object.hasOwn(defaults, path)) throw new Error("Unexpected URL");
    const value = Object.hasOwn(overrides, path) ? overrides[path] : defaults[path];
    if (value instanceof Response) return value;
    if (value instanceof Error) throw value;
    return new Response(JSON.stringify(value));
  });
}
function filter(fetchMock: ReturnType<typeof fixture>, resource: string) { return JSON.parse(new URL(String(fetchMock.mock.calls.find(([url]) => new URL(String(url)).pathname === `/api1/${resource}`)![0])).searchParams.get("filter")!); }

describe("users directory", () => {
  it("reads once, filters locally and excludes sensitive user fields", async () => {
    const fetchMock = fixture();
    const result = await new JobNimbusClient(config, fetchMock).getUsers({ query: "  JANE  " });
    expect(result).toMatchObject({ source_total: 2, total_matches: 1, returned: 1, incomplete: false, server_side_filter: false, results: [{ id: "user-1", name: "Jane Doe", is_active: true }] });
    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://app.jobnimbus.com/api1/account/users");
    expect(fetchMock).toHaveBeenCalledOnce(); expect(JSON.stringify(result)).not.toMatch(/private@example|admin|operations-test-secret/);
  });
  it("supports IDs, inactive users, and local pagination", async () => {
    const fetchMock = fixture();
    const result = await new JobNimbusClient(config, fetchMock).getUsers({ include_inactive: true, limit: 1, from: 1 });
    expect(result).toMatchObject({ total_matches: 2, returned: 1, incomplete: true, has_more: false, results: [{ id: "user-2" }] });
    expect(await new JobNimbusClient(config, fixture()).getUsers({ query: "user-2", include_inactive: true })).toMatchObject({ returned: 1 });
  });
  it("reports empty matches and byte-bounded directory failures distinctly", async () => {
    expect(await new JobNimbusClient(config, fixture()).getUsers({ query: "Nobody" })).toMatchObject({ returned: 0, total_matches: 0, incomplete: false });
    await expect(new JobNimbusClient({ ...config, maxResponseBytes: 10 }, fixture()).getUsers({})).rejects.toThrow("safety limit");
  });
  it("honors configured page sizes and explicitly reports text truncation", async () => {
    const d = { users: [{ ...directory.users[0], first_name: "x".repeat(600) }, { ...directory.users[1], is_active: true }] };
    const result = await new JobNimbusClient({ ...config, maxPageSize: 1 }, fixture({ "/api1/account/users": d })).getUsers({ limit: 20 });
    expect(result).toMatchObject({ limit: 1, returned: 1, has_more: true, next_from: 1, incomplete: true, display_text_truncated: true });
    expect(result.results[0]?.name).toHaveLength(512);
  });
  it.each([{}, { users: null }, { users: [{}] }, { users: [{ id: "../bad", is_active: true }] }, { users: [{ id: "user-1", is_active: "true" }] }, { users: [directory.users[0], directory.users[0]] }])("rejects malformed user directory: %j", async (data) => {
    await expect(new JobNimbusClient(config, fixture({ "/api1/account/users": data })).getUsers({})).rejects.toThrow(/users|user/);
  });
  it.each([{ query: " " }, { query: "x" }, { query: "x".repeat(81) }, { query: "hi\nthere" }, { limit: 21 }, { from: -1 }, { include_inactive: "yes" }, { url: "https://example.com" }])("rejects invalid directory input before HTTP", async (input) => {
    const fetchMock = fixture(); await expect(new JobNimbusClient(config, fetchMock).getUsers(input as never)).rejects.toThrow("Invalid operational"); expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("job files metadata", () => {
  it("verifies the job, reads the files wrapper and never downloads content", async () => {
    const fetchMock = fixture(); const result = await new JobNimbusClient(config, fetchMock).listJobFiles({ jnid: "job-1" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(filter(fetchMock, "files")).toEqual({ must: [{ term: { is_active: true } }], should: [{ term: { "primary.id": "job-1" } }, { term: { "related.id": "job-1" } }], minimum_should_match: 1 });
    expect(result).toMatchObject({ downloads_performed: false, incomplete: false, results: [{ jnid: "file-1", filename: "Roof.pdf", size_bytes: 1234, record_type_name: "Document" }] });
    expect(JSON.stringify(result)).not.toMatch(/hidden|https:\/\/example|private@example/);
    for (const [url, init] of fetchMock.mock.calls) { expect(new URL(String(url)).origin).toBe("https://app.jobnimbus.com"); expect(init?.method).toBe("GET"); expect(init?.body).toBeUndefined(); }
  });
  it("accepts related-only files and returns empty, limited and unknown totals honestly", async () => {
    expect(await new JobNimbusClient(config, fixture({ "/api1/files": { count: 1, files: [{ ...file, primary: null, related: [{ id: "job-1" }] }] } })).listJobFiles({ jnid: "job-1" })).toMatchObject({ returned: 1 });
    expect(await new JobNimbusClient(config, fixture({ "/api1/files": { count: 0, files: [] } })).listJobFiles({ jnid: "job-1" })).toMatchObject({ returned: 0, incomplete: false });
    expect(await new JobNimbusClient(config, fixture({ "/api1/files": { files: [] } })).listJobFiles({ jnid: "job-1" })).toMatchObject({ total_matches: null, incomplete: true });
    expect(await new JobNimbusClient(config, fixture({ "/api1/files": { count: 10, files: [file] } })).listJobFiles({ jnid: "job-1", limit: 1 })).toMatchObject({ has_more: true, next_from: 1, incomplete: true });
  });
  it("stops when the job fails or does not match", async () => {
    for (const body of [new Response("private", { status: 404 }), { jnid: "other-job" }]) {
      const fetchMock = fixture({ "/api1/jobs/job-1": body }); await expect(new JobNimbusClient(config, fetchMock).listJobFiles({ jnid: "job-1" })).rejects.toThrow(); expect(fetchMock).toHaveBeenCalledOnce();
    }
  });
  it("respects configured file-page limits and rejects excess provider records", async () => {
    const fetchMock = fixture({ "/api1/files": { count: 2, files: [file] } });
    expect(await new JobNimbusClient({ ...config, maxPageSize: 1 }, fetchMock).listJobFiles({ jnid: "job-1", limit: 20 })).toMatchObject({ limit: 1, returned: 1, incomplete: true });
    const filesUrl = fetchMock.mock.calls.find(([url]) => new URL(String(url)).pathname === "/api1/files")![0];
    expect(new URL(String(filesUrl)).searchParams.get("size")).toBe("1");
    await expect(new JobNimbusClient(config, fixture({ "/api1/files": { count: 2, files: [file, { ...file, jnid: "file-2" }] } })).listJobFiles({ jnid: "job-1", limit: 1 })).rejects.toThrow("operational");
  });
  it.each([{ results: [] }, { count: 0, files: [file] }, { count: 2, files: [] }, { count: 2, files: [file, file] }, { count: 1, files: [{ ...file, primary: { id: "wrong-job" } }] }, { count: 1, files: [{ ...file, is_active: false }] }])("rejects malformed or unrelated file pages", async (body) => {
    await expect(new JobNimbusClient(config, fixture({ "/api1/files": body })).listJobFiles({ jnid: "job-1" })).rejects.toThrow(/operational/);
  });
  it.each([{ jnid: "../bad" }, { jnid: "job-1", limit: 0 }, { jnid: "job-1", from: 9981 }, { jnid: "job-1", download: true }])("rejects invalid file input before HTTP", async (input) => {
    const fetchMock = fixture(); await expect(new JobNimbusClient(config, fetchMock).listJobFiles(input as never)).rejects.toThrow("Invalid operational"); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("leaves private files out, counts them, and pages by the rows JobNimbus returned", async () => {
    const mixed = [
      { ...file, jnid: "file-priv-true", filename: "Private settlement.pdf", is_private: true },
      { ...file, jnid: "file-priv-str", filename: "Private mark true.pdf", is_private: "true" },
      { ...file, jnid: "file-priv-one", filename: "Private mark 1.pdf", is_private: 1 },
      { ...file, jnid: "file-priv-false-str", filename: "Private mark false.pdf", is_private: "false" },
      { ...file, jnid: "file-priv-obj", filename: "Private mark object.pdf", is_private: {} },
      { ...file, jnid: "file-null", filename: "Null privacy.pdf", is_private: null },
      { ...file, jnid: "file-absent", filename: "Absent privacy.pdf", is_private: undefined },
      { ...file, jnid: "file-false", filename: "Public roof.pdf", is_private: false },
    ].map((row) => { if (row.is_private === undefined) { const { is_private: _, ...rest } = row; return rest; } return row; });
    const listed = await new JobNimbusClient(config, fixture({ "/api1/files": { count: 8, files: mixed } })).listJobFiles({ jnid: "job-1", limit: 20 });
    expect(listed).toMatchObject({ returned: 3, private_left_out: 5, incomplete: true, has_more: false, next_from: null });
    expect(listed.results.map((row) => row.jnid)).toEqual(["file-null", "file-absent", "file-false"]);
    expect(JSON.stringify(listed)).not.toMatch(/Private settlement|Private mark|file-priv-/);

    const onlyPrivate = mixed.filter((row) => String(row.jnid).startsWith("file-priv-"));
    const permitted = { ...file, jnid: "file-open", filename: "Open permit.pdf", is_private: false };
    const pages = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api1/jobs/job-1") return new Response(JSON.stringify(job));
      if (parsed.pathname !== "/api1/files") throw new Error("Unexpected URL");
      const from = Number(parsed.searchParams.get("from"));
      const size = Number(parsed.searchParams.get("size"));
      const all = [...onlyPrivate, permitted];
      return new Response(JSON.stringify({ count: all.length, files: all.slice(from, from + size) }));
    });
    const first = await new JobNimbusClient(config, pages).listJobFiles({ jnid: "job-1", limit: 5 });
    expect(first).toMatchObject({ returned: 0, private_left_out: 5, has_more: true, next_from: 5, incomplete: true, results: [] });
    const second = await new JobNimbusClient(config, pages).listJobFiles({ jnid: "job-1", limit: 5, from: first.next_from! });
    expect(second).toMatchObject({ returned: 1, private_left_out: 0, has_more: false, next_from: null, results: [{ jnid: "file-open", filename: "Open permit.pdf" }] });
  });
});

describe("operational read failures and MCP registration", () => {
  const closeables: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { await Promise.all(closeables.splice(0).map((item) => item.close())); });
  async function connect(fetchMock: typeof fetch, allowedTools = config.allowedTools) {
    const server = createServer({ ...config, allowedTools }, fetchMock); const client = new Client({ name: "operations-read-test", version: "1.0.0" }); closeables.push(client,server);
    const [a,b] = InMemoryTransport.createLinkedPair(); await Promise.all([server.connect(b),client.connect(a)]); return client;
  }
  it.each([401,403,429,500,202])("propagates HTTP %i for both tools", async (status) => {
    for (const invoke of [(c: JobNimbusClient) => c.getUsers({}), (c: JobNimbusClient) => c.listJobFiles({ jnid: "job-1" })]) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response("sensitive diagnostics", { status })); await expect(invoke(new JobNimbusClient(config, fetchMock))).rejects.toMatchObject({ status });
    }
  });
  it("does not convert file request failures into empty results", async () => {
    await expect(new JobNimbusClient(config, fixture({ "/api1/files": new Response("private",{status:403}) })).listJobFiles({jnid:"job-1"})).rejects.toMatchObject({status:403});
  });
  it("inherits network, invalid JSON and timeout safeguards", async () => {
    await expect(new JobNimbusClient(config, fixture({ "/api1/account/users": new Error("sensitive diagnostics") })).getUsers({})).rejects.toThrow("Unable to reach");
    await expect(new JobNimbusClient(config, fixture({ "/api1/account/users": new Response("not json") })).getUsers({})).rejects.toThrow("invalid JSON");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => new Promise((_resolve,reject) => { init?.signal?.addEventListener("abort",() => reject(new DOMException("aborted","AbortError")),{once:true}); }));
    await expect(new JobNimbusClient({ ...config, requestTimeoutMs:20 }, fetchMock).getUsers({})).rejects.toThrow();
  });
  it("advertises the user and file read-only tools with validated inputs and safe failures", async () => {
    const fetchMock = fixture(); const client = await connect(fetchMock);
    const calls = [{ name:"jobnimbus_get_users", arguments:{} }, { name:"jobnimbus_list_job_files",arguments:{jnid:"job-1"} }];
    const tools = (await client.listTools()).tools;
    for(const call of calls) { expect(tools.find(t=>t.name===call.name)?.annotations).toMatchObject({readOnlyHint:true,destructiveHint:false}); expect((await client.callTool(call)).isError).not.toBe(true); }
    const bad = await client.callTool({name:"jobnimbus_list_job_files",arguments:{}}); expect(bad.isError).toBe(true);
    const failureClient = await connect(async () => new Response("private",{status:403}));
    for(const call of calls) { const result = await failureClient.callTool(call);expect(result.isError).toBe(true); expect(JSON.stringify(result)).not.toContain("private"); }
  });
  it("respects allowlists and never expands write access", async () => {
    expect(resolvePermissions({OPS_MCP_ALLOWED_TOOLS:"jobnimbus_get_users,jobnimbus_create_note"}).allowedTools).toEqual(["jobnimbus_get_users"]);
    const client = await connect(fixture(),["jobnimbus_search_jobs"]);
    expect((await client.listTools()).tools.map(t=>t.name)).toEqual(["jobnimbus_search_jobs"]);
    await expect(client.callTool({name:"jobnimbus_get_users",arguments:{}})).rejects.toMatchObject({ code: -32602 });
  });
  it("keeps private file names and ids out of the list, the files section and a download", async () => {
    const privateName = "Private settlement letter.pdf";
    const privateId = "file-private-1";
    const publicName = "Open permit.pdf";
    const publicId = "file-open-1";
    const privateFile = { ...file, jnid: privateId, filename: privateName, is_private: true };
    const publicFile = { ...file, jnid: publicId, filename: publicName, is_private: false };
    const photo = { ...file, jnid: "file-photo-1", filename: "roof.jpg", record_type_name: "Photo", content_type: "image/jpeg", is_private: false };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/api1/jobs/job-1") return new Response(JSON.stringify(job));
      if (parsed.pathname === "/api1/contacts/contact-1") return new Response(JSON.stringify({ jnid: "contact-1", display_name: "Client" }));
      if (parsed.pathname === "/api1/activities") return new Response(JSON.stringify({ count: 0, activity: [] }));
      if (parsed.pathname === "/api1/tasks") return new Response(JSON.stringify({ count: 0, results: [] }));
      if (parsed.pathname === "/api1/account/settings") return new Response(JSON.stringify(SETTINGS));
      if (parsed.pathname === "/api1/files") {
        const filter = parsed.searchParams.get("filter") ?? "";
        if (filter.includes("\"jnid\"")) {
          const wanted = JSON.parse(filter).must.find((rule: { term?: { jnid?: string } }) => rule.term?.jnid)?.term?.jnid;
          const row = wanted === privateId ? privateFile : wanted === publicId ? publicFile : null;
          return new Response(JSON.stringify(row ? { count: 1, files: [row] } : { count: 0, files: [] }));
        }
        if (filter.includes("must_not")) return new Response(JSON.stringify({ count: 2, files: [privateFile, publicFile] }));
        if (filter.includes("Photo")) return new Response(JSON.stringify({ count: 1, files: [photo] }));
        return new Response(JSON.stringify({ count: 2, files: [privateFile, publicFile] }));
      }
      throw new Error(`Unexpected URL ${parsed.pathname}`);
    });
    const client = await connect(fetchMock);
    const listed = await client.callTool({ name: "jobnimbus_list_job_files", arguments: { jnid: "job-1" } });
    const listedText = JSON.stringify(listed);
    expect(listed.isError).not.toBe(true);
    expect(listedText).toContain(publicName);
    expect(listedText).toContain(publicId);
    expect(listedText).not.toContain(privateName);
    expect(listedText).not.toContain(privateId);
    expect(JSON.parse((listed.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ private_left_out: 1, returned: 1, incomplete: true });

    const context = await client.callTool({ name: "jobnimbus_get_job_context", arguments: { jnid: "job-1", include: ["files"] } });
    const contextText = JSON.stringify(context);
    expect(context.isError).not.toBe(true);
    expect(contextText).toContain(publicName);
    expect(contextText).toContain(publicId);
    expect(contextText).not.toContain(privateName);
    expect(contextText).not.toContain(privateId);
    expect(JSON.parse((context.content as Array<{ text: string }>)[0]!.text).files.data).toMatchObject({
      documents_total: 2, photos_count: 1, private_left_out: 1, returned: 1, incomplete: true,
    });

    const download = await client.callTool({ name: "jobnimbus_get_job_file", arguments: { job_jnid: "job-1", file_jnid: privateId } });
    expect(download.isError).toBe(true);
    expect(JSON.stringify(download)).toContain("This file is private in JobNimbus, so it is never returned.");
    expect(JSON.stringify(download)).not.toContain(privateName);
  });
});
