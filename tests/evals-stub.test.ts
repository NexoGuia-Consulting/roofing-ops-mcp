import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { profileOf } from "../scripts/evals/catalog.mjs";
import { DEFAULT_DRAFT_RESULT, NO_FIXTURE_TEXT, createStub, loadFixtures } from "../scripts/evals/stub-server.mjs";

const ROOT = join(__dirname, "..");
const CATALOG_PATH = join(ROOT, "evals/catalog/baseline.json");
const FIXTURES_PATH = join(ROOT, "evals/examples/fixtures.json");
const CATALOG = JSON.parse(readFileSync(CATALOG_PATH, "utf8"));
const FIXTURES = JSON.parse(readFileSync(FIXTURES_PATH, "utf8"));
const OPS_PODIUM = profileOf(CATALOG, "ops-podium");

function stub(fixtures: object | undefined = FIXTURES) {
  const log: Array<Record<string, unknown>> = [];
  const server = createStub(OPS_PODIUM, fixtures, (entry: Record<string, unknown>) => { log.push(entry); });
  let id = 0;
  const request = (method: string, params?: object) => server.handle({ jsonrpc: "2.0", id: ++id, method, params });
  const callTool = (name: string, args: object) => request("tools/call", { name, arguments: args })?.result;
  return { server, log, request, callTool };
}

describe("evaluation stub server", () => {
  it("serves the catalog's tools and instructions verbatim", () => {
    const { request, log } = stub();
    const initialized = request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(initialized?.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: false } }, instructions: OPS_PODIUM.instructions });
    expect(request("tools/list")?.result).toEqual({ tools: OPS_PODIUM.tools });
    expect(log).toEqual([
      { event: "initialize", protocol_version: "2025-06-18", client: "test" },
      { event: "tools/list", tools: 49, names: OPS_PODIUM.tools.map((tool) => tool.name) },
    ]);
  });

  it("records the names it served on tools/list, and keeps the count", () => {
    const { request, log } = stub();
    request("tools/list");
    expect(log).toEqual([
      { event: "tools/list", tools: 49, names: OPS_PODIUM.tools.map((tool) => tool.name) },
    ]);
  });

  it("answers an unknown protocol version with its newest one", () => {
    expect(stub().request("initialize", { protocolVersion: "1999-01-01" })?.result).toMatchObject({ protocolVersion: "2025-11-25" });
  });

  it("answers a call from the first fixture whose argument checks pass, as compact JSON text", () => {
    const { callTool, log } = stub();
    const result = callTool("jobnimbus_search_jobs", { query: "Harbor Lane" });
    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(FIXTURES.responses[0].result) }] });
    expect(log.at(-1)).toMatchObject({ event: "call", seq: 1, tool: "jobnimbus_search_jobs", outcome: "fixture", fixture: 0 });
  });

  it("rejects arguments that fail the published schema, as a parameter error", () => {
    const { callTool, log } = stub();
    const result = callTool("jobnimbus_search_jobs", { query: "Harbor Lane", field: "street" });
    expect(result?.isError).toBe(true);
    expect(result?.content[0].text).toMatch(/^Input validation error: Invalid arguments for tool jobnimbus_search_jobs: field: must be one of/);
    expect(log.at(-1)).toMatchObject({ outcome: "param_error", param_errors: [expect.stringContaining("field")] });
  });

  it("answers a write with a draft and never anything else when no fixture matches", () => {
    const { callTool, log } = stub();
    const result = callTool("jobnimbus_create_note", { note: "Called the customer", primary_id: "jnexample0001" });
    expect(result).toEqual({ content: [{ type: "text", text: JSON.stringify(DEFAULT_DRAFT_RESULT) }] });
    expect(log.at(-1)).toMatchObject({ outcome: "default_draft" });
  });

  it("answers a read with no fixture as an error that says so", () => {
    const { callTool, log } = stub();
    expect(callTool("jobnimbus_search_jobs", { query: "Ocean Drive" })).toEqual({ isError: true, content: [{ type: "text", text: NO_FIXTURE_TEXT }] });
    expect(log.at(-1)).toMatchObject({ outcome: "no_fixture" });
  });

  it("serves fixture errors and plain-text fixtures", () => {
    const { callTool } = stub({
      format: "ops-eval-fixtures/1",
      responses: [
        { tool: "jobnimbus_get_job", when: [{ path: "jnid", op: "equals", value: "gone" }], isError: true, text: "Not found" },
        { tool: "jobnimbus_get_job", text: "plain" },
      ],
    });
    expect(callTool("jobnimbus_get_job", { jnid: "gone" })).toEqual({ isError: true, content: [{ type: "text", text: "Not found" }] });
    expect(callTool("jobnimbus_get_job", { jnid: "other" })).toEqual({ content: [{ type: "text", text: "plain" }] });
  });

  it("refuses a tool the catalog does not have", () => {
    const { callTool, log } = stub();
    expect(callTool("jobnimbus_list_jobs", {})).toEqual({ isError: true, content: [{ type: "text", text: "Tool jobnimbus_list_jobs not found" }] });
    expect(log.at(-1)).toMatchObject({ outcome: "unknown_tool" });
  });

  it("ignores notifications and answers unknown methods with method not found", () => {
    const { server, request } = stub();
    expect(server.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();
    expect(request("resources/list")?.error).toEqual({ code: -32601, message: "Method not found: resources/list" });
    expect(request("ping")?.result).toEqual({});
  });

  it("refuses a malformed fixture file", () => {
    expect(() => loadFixtures({ format: "x" })).toThrow(/Not a fixture file/);
    expect(() => loadFixtures({ format: "ops-eval-fixtures/1", responses: [{ result: {} }] })).toThrow(/needs a tool name/);
    expect(() => loadFixtures({ format: "ops-eval-fixtures/1", responses: [{ tool: "t" }] })).toThrow(/needs a result or a text/);
    expect(() => loadFixtures({ format: "ops-eval-fixtures/1", responses: [{ tool: "t", result: {}, when: {} }] })).toThrow(/list of argument checks/);
  });
});

describe("evaluation stub server over stdio", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-eval-stub-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("speaks newline-delimited JSON-RPC and writes the call log", async () => {
    const logPath = join(dir, "calls.jsonl");
    const child = spawn(process.execPath, [join(ROOT, "scripts/evals/stub-server.mjs"), "--catalog", CATALOG_PATH, "--profile", "ops-podium", "--fixtures", FIXTURES_PATH, "--log", logPath]);
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    child.stdin.end([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "jobnimbus_get_job_context", arguments: { jnid: "jnexample0001" } } },
    ].map((message) => JSON.stringify(message)).join("\n") + "\nnot json\n");
    expect(await closed).toBe(0);
    const answers = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(answers.map((answer) => answer.id)).toEqual([1, 2, 3, null]);
    expect(answers[1].result.tools).toHaveLength(49);
    expect(JSON.parse(answers[2].result.content[0].text)).toEqual(FIXTURES.responses[1].result);
    expect(answers[3].error.code).toBe(-32700);
    const log = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(log.map((entry) => entry.event)).toEqual(["initialize", "tools/list", "call"]);
    expect(log[2]).toMatchObject({ tool: "jobnimbus_get_job_context", outcome: "fixture", fixture: 1 });
  });
});

describe("evaluation stub server: edge cases", () => {
  it.each([
    [{ path: "jnid", op: "equal", value: "x" }, /unknown op "equal"/],
    [{ path: "jnid", op: "matches", value: "(" }, /Invalid regular expression/],
    [{ path: "jnid", op: "oneOf", value: "x" }, /oneOf needs a list/],
    [{ op: "present" }, /needs a path/],
  ])("refuses a fixture whose argument check is invalid (%j)", (check, message) => {
    expect(() => loadFixtures({ format: "ops-eval-fixtures/1", responses: [{ tool: "jobnimbus_get_job", when: [check], result: {} }] })).toThrow(message);
  });

  it("survives a request that makes it fail, answers with an internal error and logs it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-eval-stub-crash-"));
    const logPath = join(dir, "calls.jsonl");
    const catalogPath = join(dir, "catalog.json");
    const { writeFileSync } = await import("node:fs");
    // A pattern this check cannot compile: the call throws inside the stub.
    writeFileSync(catalogPath, JSON.stringify({ format: "ops-eval-catalog/1", profiles: { "ops-podium": { instructions: "", tools: [{ name: "t", inputSchema: { type: "object", properties: { q: { type: "string", pattern: "(" } } } }] } } }));
    const child = spawn(process.execPath, [join(ROOT, "scripts/evals/stub-server.mjs"), "--catalog", catalogPath, "--log", logPath]);
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    child.stdin.end([
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t", arguments: { q: "x" } } },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ].map((message) => JSON.stringify(message)).join("\n") + "\n");
    expect(await closed).toBe(0);
    const answers = stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(answers[0]).toMatchObject({ id: 1, error: { code: -32603 } });
    expect(answers[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    const log = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(log[0]).toMatchObject({ event: "stub_error", message: expect.stringContaining("Invalid regular expression") });
    rmSync(dir, { recursive: true, force: true });
  });
});
