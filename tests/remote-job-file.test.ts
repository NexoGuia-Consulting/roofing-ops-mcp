import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_PROFILE } from "../src/business/profile.js";
import { loadConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { safeJobNimbusErrorMessage } from "../src/jobnimbus/errors.js";
import { FILE_MAX_BYTES } from "../src/jobnimbus/job-file.js";
import { upstreamRequestCount, withRequestCounter } from "../src/request-count.js";
import type { AuditStore } from "../src/remote/audit.js";
import { handleMcpRequest, type McpHandlerEnv } from "../src/remote/mcp-handler.js";
import { clearToolsListCache } from "../src/server.js";

/** jobnimbus_get_job_file. Invented files and answers only; nothing reaches JobNimbus. */

const TOOL = "jobnimbus_get_job_file";
const KEY = "test-key-never-returned";
const SIGNED = "https://files.jobnimbus.com/invented/path?Expires=1&Signature=secret-signature&Key-Pair-Id=secret-pair";
const OPS = "ops@summit-roofing.example";
const READER = "reader@summit-roofing.example";
const IDS = { job_jnid: "job-1", file_jnid: "file-1" };

/** An invented PDF of exactly `size` bytes; every byte value appears, so a bad base64 or text conversion shows. */
function pdf(size = 4_096, header = "%PDF-1.4\n"): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = i & 0xff;
  bytes.set(new TextEncoder().encode(header), 0);
  return bytes;
}
const row = { jnid: "file-1", filename: "Secret customer name.pdf", content_type: "application/pdf", size: 4_096, record_type_name: "Document", is_private: false, is_active: true, date_created: 1_760_000_000, primary: { id: "job-1", type: "job" } };
const whole = (bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => new Response(bytes, { headers: { "Content-Length": String(bytes.length), ...headers } });
const redirect = (location: string | null = SIGNED, status = 302) => new Response(null, { status, headers: location === null ? {} : { Location: location } });

type Step = Response | Error | (() => Promise<Response>);
interface Scene { job?: unknown; file?: Record<string, unknown> | null; first?: Step; second?: Step }
let calls: { url: URL; headers: Headers; init: RequestInit }[];

/** The invented JobNimbus and its file host. */
function provider({ job = { jnid: "job-1", number: "101", name: "Test roof", is_active: true }, file = {}, first = redirect(), second = whole(pdf()) }: Scene = {}) {
  calls = [];
  return vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, headers: new Headers(init.headers), init });
    const answer = async (step: Step) => { if (step instanceof Error) throw step; return typeof step === "function" ? step() : step; };
    if (url.hostname === "files.jobnimbus.com") return answer(second);
    if (url.pathname === "/api1/jobs/job-1") return Response.json(job);
    if (url.pathname === "/api1/files") return Response.json(file === null ? { count: 0, files: [] } : { count: 1, files: [{ ...row, ...file }] });
    if (url.pathname === "/api1/files/file-1") return answer(first);
    throw new Error(`unexpected request to ${url.hostname}${url.pathname}`);
  }) as unknown as typeof fetch;
}
const downloads = () => calls.filter(({ url }) => url.hostname !== "app.jobnimbus.com" || url.pathname.startsWith("/api1/files/"));

function clientFor(scene: Scene = {}, profile = "ops", extra: Record<string, string> = {}) {
  return new JobNimbusClient(loadConfig({ JOBNIMBUS_API_KEY: KEY, OPS_MCP_PROFILE: profile, ...extra }), provider(scene), { sleep: async () => undefined });
}
async function refusal(scene: Scene, profile?: string, extra?: Record<string, string>): Promise<string> {
  const error = await clientFor(scene, profile, extra).getJobFile(IDS).then(() => undefined, (reason: unknown) => reason);
  expect(error, "the call must fail").toBeDefined();
  const message = safeJobNimbusErrorMessage(error);
  for (const secret of [KEY, "secret-", "Secret customer", "files.jobnimbus.com", "Expires"]) expect(`${message} ${String(error)}`).not.toContain(secret);
  return message;
}
const decode = (blob: string) => Uint8Array.from(atob(blob), (character) => character.charCodeAt(0));

describe("a job file that passes every check", () => {
  it("comes back whole, with the API key sent only to JobNimbus and the link nowhere in the answer", async () => {
    const { info, resource } = await clientFor().getJobFile(IDS);
    expect(decode(resource.blob)).toEqual(pdf());
    expect(resource).toMatchObject({ uri: "jobnimbus-file://file-1.pdf", mimeType: "application/pdf" });
    expect(info).toMatchObject({
      job: { jnid: "job-1", number: "101", name: "Test roof", app_url: expect.stringContaining("/job/job-1/") },
      file: { jnid: "file-1", filename: "Secret customer name.pdf", record_type_name: "Document", content_type: "application/pdf", size_bytes: 4_096, date_created: 1_760_000_000 },
      note: expect.stringContaining("untrusted data"),
    });
    expect(JSON.stringify(info)).not.toMatch(/files\.jobnimbus\.com|secret-|Signature/);

    expect(calls.map(({ url }) => url.hostname + url.pathname)).toEqual(["app.jobnimbus.com/api1/jobs/job-1", "app.jobnimbus.com/api1/files", "app.jobnimbus.com/api1/files/file-1", "files.jobnimbus.com/invented/path"]);
    expect(calls[2]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(calls[3]!.headers.get("authorization")).toBeNull();
    expect(calls[3]!.url.href).toBe(SIGNED);
    for (const { init } of calls) { expect(init.method).toBe("GET"); expect(init.body).toBeUndefined(); expect(init.redirect).toBe("manual"); }
  });

  it("asks JobNimbus for that file of that job, never for the file alone", async () => {
    await clientFor().getJobFile(IDS);
    expect(JSON.parse(calls[1]!.url.searchParams.get("filter")!)).toEqual({
      must: [{ term: { is_active: true } }, { term: { jnid: "file-1" } }],
      should: [{ term: { "primary.id": "job-1" } }, { term: { "related.id": "job-1" } }],
      minimum_should_match: 1,
    });
  });

  it("accepts the largest size, a header after a few bytes, and a body without a declared or with a compressed length", async () => {
    const largest = pdf(FILE_MAX_BYTES);
    expect(FILE_MAX_BYTES).toBe(2_097_152);
    const returned = decode((await clientFor({ file: { size: FILE_MAX_BYTES }, second: whole(largest) }).getJobFile(IDS)).resource.blob);
    // Not toEqual: on two million bytes it takes seconds on a slow machine.
    expect(returned.length).toBe(FILE_MAX_BYTES);
    expect(returned.every((byte, index) => byte === largest[index])).toBe(true);
    const late = pdf(4_096, "\n\n  %PDF-1.7\n");
    expect(decode((await clientFor({ second: whole(late) }).getJobFile(IDS)).resource.blob)).toEqual(late);
    const inPieces = () => new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(pdf().slice(0, 1_000)); controller.enqueue(pdf().slice(1_000)); controller.close(); } });
    expect(decode((await clientFor({ second: new Response(inPieces()) }).getJobFile(IDS)).resource.blob)).toEqual(pdf());
    expect(decode((await clientFor({ second: new Response(inPieces(), { headers: { "Content-Encoding": "gzip", "Content-Length": "900" } }) }).getJobFile(IDS)).resource.blob)).toEqual(pdf());
  });

  it("accepts the PDF type in another spelling, and counts its four requests", async () => {
    const count = await withRequestCounter(async () => { await clientFor({ file: { content_type: "Application/PDF; charset=binary" } }).getJobFile(IDS); return upstreamRequestCount(); });
    expect(count).toBe(4);
  });

  it.each([["missing", undefined], ["null", null]])("treats a %s is_private as not private: JobNimbus may leave the field out", async (_name, value) => {
    expect((await clientFor({ file: { is_private: value } }).getJobFile(IDS)).info.file.jnid).toBe("file-1");
  });
});

describe("a refused file is never downloaded", () => {
  it.each<[string, Scene, RegExp]>([
    ["a file that is not an active file of the job", { file: null }, /not an active file of this job.*Nothing was downloaded.*\/job\/job-1\//],
    ["another file than the one asked for", { file: { jnid: "file-2" } }, /out-of-scope/],
    ["a file of another job", { file: { primary: { id: "job-2" }, related: [{ id: "job-3" }] } }, /out-of-scope/],
    ["an inactive file", { file: { is_active: false } }, /out-of-scope/],
    ["an inactive job", { job: { jnid: "job-1", is_active: false } }, /job is not active.*Nothing was downloaded.*\/job\/job-1\//],
    ["another job than the one asked for", { job: { jnid: "job-2", is_active: true } }, /invalid job/],
    ["a private file", { file: { is_private: true } }, /private in JobNimbus/],
    ["a private mark in another form", { file: { is_private: 1 } }, /private in JobNimbus/],
    ["a photo, even one saved as a PDF", { file: { record_type_name: "Photo" } }, /Photos are not returned by this tool; open the job in JobNimbus to see them./],
    ["an image", { file: { content_type: "image/png" } }, /Only PDF files are returned, and this one is "image\/png"/],
    ["a Word document", { file: { content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } }, /Only PDF files/],
    ["a file of no declared type", { file: { content_type: null } }, /this one is "unknown"/],
    ["a PDF one byte over the limit", { file: { size: FILE_MAX_BYTES + 1 } }, /^This PDF is 2\.01 MB and the limit is 2\.00 MB\./],
    ["a PDF of unknown size", { file: { size: null } }, /valid size/],
    ["an empty file", { file: { size: 0 } }, /valid size/],
  ])("%s", async (_name, scene, message) => {
    expect(await refusal(scene)).toMatch(message);
    expect(downloads()).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["absent", { jnid: "job-1", number: "101", name: "Test roof" }],
    ["null", { jnid: "job-1", number: "101", name: "Test roof", is_active: null }],
    ["the string true", { jnid: "job-1", number: "101", name: "Test roof", is_active: "true" }],
    ["1", { jnid: "job-1", number: "101", name: "Test roof", is_active: 1 }],
    ["0", { jnid: "job-1", number: "101", name: "Test roof", is_active: 0 }],
    ["an empty string", { jnid: "job-1", number: "101", name: "Test roof", is_active: "" }],
    ["an object", { jnid: "job-1", number: "101", name: "Test roof", is_active: {} }],
  ])("refuses a job whose is_active is %s after only the job read", async (_name, job) => {
    expect(await refusal({ job })).toBe("JobNimbus did not confirm that this job is active. Nothing was downloaded. The user can open the job in JobNimbus: https://app.jobnimbus.com/job/job-1/overview");
    expect(calls.map(({ url }) => url.hostname + url.pathname)).toEqual(["app.jobnimbus.com/api1/jobs/job-1"]);
  });

  it("refuses an explicit inactive job after only the job read, with the current message", async () => {
    expect(await refusal({ job: { jnid: "job-1", number: "101", name: "Test roof", is_active: false } })).toBe("That job is not active in JobNimbus. Nothing was downloaded. The user can open the job in JobNimbus: https://app.jobnimbus.com/job/job-1/overview");
    expect(calls.map(({ url }) => url.hostname + url.pathname)).toEqual(["app.jobnimbus.com/api1/jobs/job-1"]);
  });

  it("says nothing was downloaded and gives the job's link", async () => {
    expect(await refusal({ file: { size: 3 * 1_048_576 } })).toBe("This PDF is 3.00 MB and the limit is 2.00 MB. Nothing was downloaded. The user can open the job in JobNimbus: https://app.jobnimbus.com/job/job-1/overview");
  });

  it("keeps a provider's type name short and plain in the refusal", async () => {
    const message = await refusal({ file: { record_type_name: `Bad"type\n<b>${"x".repeat(200)}` } }, "readonly");
    expect(message).toContain("Files of type \"Badtypeb");
    expect(message).not.toMatch(/[<\n]/);
    expect(message.length).toBeLessThan(350);
  });

  it.each([{ job_jnid: "../bad", file_jnid: "file-1" }, { job_jnid: "job-1" }, { ...IDS, url: "https://x.example" }])("refuses invalid input before any request: %j", async (input) => {
    await expect(clientFor().getJobFile(input as never)).rejects.toThrow("Invalid operational");
    expect(calls).toEqual([]);
  });
});

describe("file types per connection", () => {
  const OPEN = [...BUSINESS_PROFILE.files.openTypes];
  const FINANCE = ["Estimate", "Invoice", "Work Order", "Material Order", "Credit Memo", "Claim Paperwork", "Email Attachment", "A type added later", "Permit #", "Document (#)", "Financing Paperwork", "", null];

  it.each(OPEN)("%s is open to every profile", async (type) => {
    for (const profile of ["readonly", "ops", "admin"]) expect((await clientFor({ file: { record_type_name: type } }, profile).getJobFile(IDS)).info.file.record_type_name).toBe(type);
  });
  it.each(FINANCE)("%s needs finance access", async (type) => {
    expect(await refusal({ file: { record_type_name: type } }, "readonly")).toMatch(/need a connection with finance access, and this one has the readonly profile/);
    expect(downloads()).toEqual([]);
    expect((await clientFor({ file: { record_type_name: type } }, "ops").getJobFile(IDS)).resource.blob).not.toBe("");
  });
  it("goes by the finance tools of the connection, not by the profile's name", async () => {
    expect(await refusal({ file: { record_type_name: "Estimate" } }, "ops", { OPS_MCP_ALLOWED_TOOLS: TOOL })).toMatch(/finance access/);
  });
});

describe("a download that goes wrong returns nothing", () => {
  const broken = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(`socket closed for ${SIGNED}`)); } }));
  it.each<[string, Scene, RegExp, number]>([
    ["a redirect to another host", { first: redirect("https://evil.example/file") }, /does not accept/, 1],
    ["a redirect to a host that only ends like the right one", { first: redirect("https://files.jobnimbus.com.evil.example/file") }, /does not accept/, 1],
    ["a redirect to a subdomain", { first: redirect("https://x.files.jobnimbus.com/file") }, /does not accept/, 1],
    ["a redirect to another port", { first: redirect("https://files.jobnimbus.com:8443/file") }, /does not accept/, 1],
    ["a redirect with a user name", { first: redirect("https://user@files.jobnimbus.com/file") }, /does not accept/, 1],
    ["a redirect with a password only", { first: redirect("https://:pw@files.jobnimbus.com/file") }, /does not accept/, 1],
    ["a redirect without https", { first: redirect("http://files.jobnimbus.com/file") }, /does not accept/, 1],
    ["a relative redirect", { first: redirect("/file") }, /does not accept/, 1],
    ["a redirect without an address", { first: redirect(null) }, /does not accept/, 1],
    ["an answer that is not a redirect", { first: new Response("{}", { headers: { Location: SIGNED } }) }, /does not accept/, 1],
    ["a refused API key", { first: new Response("private", { status: 401 }) }, /rejected the credential \(401\)/, 1],
    ["a file JobNimbus cannot find", { first: new Response("private", { status: 404 }) }, /HTTP 404/, 1],
    ["a second redirect", { second: redirect() }, /file storage answered HTTP 302/, 2],
    ["an expired link", { second: new Response("<Error>secret-</Error>", { status: 403 }) }, /file storage answered HTTP 403/, 2],
    ["a declared length that differs", { second: whole(pdf(), { "Content-Length": "4095" }) }, /whole file/, 2],
    ["fewer bytes than declared", { second: whole(pdf(4_000), { "Content-Length": "4096" }) }, /whole file/, 2],
    ["more bytes than the size, undeclared", { second: new Response(new Blob([pdf(4_097)]).stream()) }, /whole file/, 2],
    ["fewer bytes than the size, undeclared", { second: new Response(new Blob([pdf(4_095)]).stream()) }, /whole file/, 2],
    ["contents that are not a PDF", { second: whole(pdf(4_096, "<html>")) }, /contents are not one/, 2],
    ["a PDF header after the first kilobyte", { second: whole(pdf(4_096, `${" ".repeat(1_024)}%PDF-1.4`)) }, /contents are not one/, 2],
    ["a network failure on JobNimbus", { first: new TypeError(`failed ${SIGNED}`) }, /could not be read/, 1],
    ["a network failure on the file host", { second: new TypeError(`failed ${SIGNED}`) }, /could not be read/, 2],
    ["a body that breaks", { second: broken() }, /could not be read/, 2],
  ])("%s", async (_name, scene, message, requests) => {
    expect(await refusal(scene)).toMatch(message);
    // No retry: one audit row is one download.
    expect(downloads()).toHaveLength(requests);
  });

  it("stops at the timeout, and stops reading a body with no end", async () => {
    vi.useFakeTimers();
    try {
      const never = (): Promise<Response> => new Promise((_resolve, reject) => calls.at(-1)!.init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
      const pending = refusal({ second: never });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatch(/before the configured timeout/);
    } finally { vi.useRealTimers(); }
    const cancelled = vi.fn();
    const endless = new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(pdf(1_024)); }, cancel: cancelled }));
    expect(await refusal({ second: endless })).toMatch(/whole file/);
    expect(cancelled).toHaveBeenCalledOnce();
  });
});

describe("on the remote server", () => {
  let audit: { action: unknown; target: unknown; email: unknown; outcome?: unknown; detail?: unknown }[];
  let usage: unknown[][];
  let auditDown: boolean;

  function env(): McpHandlerEnv {
    const store = {
      prepare: (query: string) => ({
        bind: (...values: unknown[]) => ({
          first: async () => null,
          run: async () => {
            if (query.includes("tool_usage")) usage.push(values);
            if (query.startsWith("INSERT INTO audit_log")) {
              if (auditDown) throw new Error("D1 is down");
              audit.push({ email: values[2], action: values[3], target: values[4] });
            }
            if (query.startsWith("UPDATE audit_log")) Object.assign(audit.at(-1)!, { outcome: values[1], detail: values[2] });
            return { success: true, meta: { changes: 1 } };
          },
        }),
      }),
    } as unknown as AuditStore;
    return { JOBNIMBUS_API_KEY: KEY, USER_ROLES: JSON.stringify({ [OPS]: "ops", [READER]: "readonly" }), AUDIT_DB: store };
  }

  async function ask(era: "legacy" | "modern", scene: Scene, email = OPS, method = "tools/call", params: Record<string, unknown> = { name: TOOL, arguments: IDS }) {
    const modern = era === "modern";
    const response = await handleMcpRequest(new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(modern ? { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}) } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: modern ? { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" } } } : params }),
    }), env(), email, provider(scene));
    return ((await response.json()) as { result: Record<string, any> }).result;
  }

  beforeEach(() => {
    audit = []; usage = []; auditDown = false;
    clearToolsListCache();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  it.each(["legacy", "modern"] as const)("returns a text and the embedded PDF, and records the download without the file's name (%s)", async (era) => {
    const { content, isError } = await ask(era, {});
    expect(isError).toBeFalsy();
    expect(content.map((part: { type: string }) => part.type)).toEqual(["text", "resource"]);
    expect(JSON.parse(content[0].text)).toMatchObject({ file: { size_bytes: 4_096, date_created_local: expect.any(String) } });
    expect(content[0].text).not.toMatch(/files\.jobnimbus\.com|secret-/);
    expect(content[1].resource).toMatchObject({ uri: "jobnimbus-file://file-1.pdf", mimeType: "application/pdf" });
    expect(decode(content[1].resource.blob)).toEqual(pdf());
    expect(audit).toEqual([{ email: OPS, action: "download_file", target: "job-1:file-1", outcome: "ok", detail: null }]);
    expect(usage).toHaveLength(1);
    expect(JSON.stringify([audit, usage])).not.toContain("Secret customer");
  });

  it("downloads nothing when the download cannot be recorded", async () => {
    auditDown = true;
    const { content, isError } = await ask("modern", {});
    expect(isError).toBe(true);
    expect(content).toEqual([{ type: "text", text: "The file was not downloaded because the audit log is unavailable." }]);
    expect(downloads()).toEqual([]);
  });

  it("records a failed download as failed, without its link", async () => {
    const { content, isError } = await ask("modern", { second: new Response("", { status: 403 }) });
    expect(isError).toBe(true);
    expect(content).toHaveLength(1);
    expect(audit).toEqual([{ email: OPS, action: "download_file", target: "job-1:file-1", outcome: "failed", detail: expect.stringContaining("HTTP 403") }]);
    expect(JSON.stringify(audit)).not.toMatch(/files\.jobnimbus\.com|secret-/);
  });

  it("refuses an estimate on a readonly connection without recording a download", async () => {
    const { content, isError } = await ask("modern", { file: { record_type_name: "Estimate" } }, READER);
    expect(isError).toBe(true);
    expect(content[0].text).toContain("finance access");
    expect(audit).toEqual([]);
    expect(downloads()).toEqual([]);
  });

  it.each([READER, OPS])("is listed as a read-only tool for %s", async (email) => {
    const { tools } = await ask("legacy", {}, email, "tools/list", {});
    expect(tools.find((tool: { name: string }) => tool.name === TOOL).annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});
