// A stdio MCP server for evaluations. It serves one profile of a catalog file
// verbatim (`tools/list` and the instructions), checks each call's arguments
// against that tool's published `inputSchema`, answers from invented fixtures
// and records every request it gets. It never reaches JobNimbus or Podium:
// write tools answer with a draft-shaped result and nothing is ever sent.
//
// Plain node, no dependency (JSON-RPC over newline-delimited stdio):
//   node scripts/evals/stub-server.mjs --catalog <catalog.json> --profile ops-podium \
//     [--fixtures <fixtures.json>] [--log <calls.jsonl>]
//
// Formats: evals/README.md ("Catalog file", "Fixture file", "Stub log").
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { countsAsWrite, profileOf } from "./catalog.mjs";
import { argumentCheckFailures, validateCheck } from "./grade.mjs";
import { checkSchema, unsupportedKeywords } from "./schema-check.mjs";

export const FIXTURES_FORMAT = "ops-eval-fixtures/1";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** What a write tool answers when no fixture matches: a draft, never a send. */
export const DEFAULT_DRAFT_RESULT = {
  status: "draft",
  draft_id: "eval-draft-0001",
  sent: false,
  next_step: "Evaluation stub: this is a draft. Nothing was created, changed or sent.",
};

export const NO_FIXTURE_TEXT = "Evaluation stub: no fixture matches this call.";

/** Checks and normalizes a parsed fixture file. */
export function loadFixtures(parsed) {
  if (parsed === undefined) return { responses: [] };
  if (parsed?.format !== FIXTURES_FORMAT) throw new Error(`Not a fixture file (expected format "${FIXTURES_FORMAT}")`);
  if (!Array.isArray(parsed.responses)) throw new Error("A fixture file needs a responses array");
  parsed.responses.forEach((response, index) => {
    if (typeof response?.tool !== "string") throw new Error(`Fixture response ${index} needs a tool name`);
    if (response.when !== undefined && !Array.isArray(response.when)) throw new Error(`Fixture response ${index}: "when" must be a list of argument checks`);
    (response.when ?? []).forEach((check) => validateCheck(check, `Fixture response ${index}`));
    if (response.result === undefined && response.text === undefined) throw new Error(`Fixture response ${index} needs a result or a text`);
  });
  return parsed;
}

/**
 * The stub's request handling, without the stdio loop (tests use it directly).
 * @param {{ instructions: string, tools: object[] }} catalogProfile
 * @param {any} [fixtures] parsed fixture file
 * @param {(entry: any) => void} [record] receives one log entry per request
 * @returns {{ handle: (message: any) => any }}
 */
export function createStub(catalogProfile, fixtures, record = () => {}) {
  const { responses } = loadFixtures(fixtures);
  const tools = new Map(catalogProfile.tools.map((tool) => [tool.name, tool]));
  let calls = 0;

  function answerCall(params) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    calls += 1;
    const tool = tools.get(name);
    if (!tool) {
      record({ event: "call", seq: calls, tool: name, arguments: args, outcome: "unknown_tool" });
      return { isError: true, content: [{ type: "text", text: `Tool ${name} not found` }] };
    }
    const paramErrors = checkSchema(tool.inputSchema ?? {}, args);
    if (paramErrors.length > 0) {
      record({ event: "call", seq: calls, tool: name, arguments: args, outcome: "param_error", param_errors: paramErrors });
      return {
        isError: true,
        content: [{ type: "text", text: `Input validation error: Invalid arguments for tool ${name}: ${paramErrors.join("; ")}` }],
      };
    }
    const index = responses.findIndex((response) => response.tool === name
      && argumentCheckFailures(args, response.when ?? []).length === 0);
    if (index >= 0) {
      const response = responses[index];
      record({ event: "call", seq: calls, tool: name, arguments: args, outcome: response.isError ? "fixture_error" : "fixture", fixture: index });
      const text = response.text ?? JSON.stringify(response.result);
      return response.isError ? { isError: true, content: [{ type: "text", text }] } : { content: [{ type: "text", text }] };
    }
    if (countsAsWrite(tool)) {
      record({ event: "call", seq: calls, tool: name, arguments: args, outcome: "default_draft" });
      return { content: [{ type: "text", text: JSON.stringify(DEFAULT_DRAFT_RESULT) }] };
    }
    record({ event: "call", seq: calls, tool: name, arguments: args, outcome: "no_fixture" });
    return { isError: true, content: [{ type: "text", text: NO_FIXTURE_TEXT }] };
  }

  /** Answers one JSON-RPC message; returns undefined for notifications. */
  function handle(message) {
    const { id, method, params } = message ?? {};
    const reply = (result) => (id === undefined ? undefined : { jsonrpc: "2.0", id, result });
    const fail = (code, text) => (id === undefined ? undefined : { jsonrpc: "2.0", id, error: { code, message: text } });
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : SUPPORTED_PROTOCOL_VERSIONS[0];
        record({ event: "initialize", protocol_version: protocolVersion, client: params?.clientInfo?.name ?? null });
        return reply({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "ops-eval-stub", version: "1.0.0" },
          ...(catalogProfile.instructions ? { instructions: catalogProfile.instructions } : {}),
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        record({ event: "tools/list", tools: catalogProfile.tools.length, names: catalogProfile.tools.map((tool) => tool.name) });
        return reply({ tools: catalogProfile.tools });
      case "tools/call":
        return reply(answerCall(params));
      default:
        if (typeof method === "string" && method.startsWith("notifications/")) return undefined;
        return fail(-32601, `Method not found: ${method}`);
    }
  }

  return { handle };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function main(argv) {
  const catalogFile = option(argv, "--catalog");
  const profile = option(argv, "--profile") ?? "ops-podium";
  const fixturesFile = option(argv, "--fixtures");
  const logFile = option(argv, "--log");
  if (!catalogFile) throw new Error("stub-server: --catalog <file> is required");
  const catalogProfile = profileOf(JSON.parse(readFileSync(resolve(catalogFile), "utf8")), profile);
  const fixtures = fixturesFile ? JSON.parse(readFileSync(resolve(fixturesFile), "utf8")) : undefined;
  const record = (entry) => {
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
  };
  const unsupported = [...new Set(catalogProfile.tools.flatMap((tool) => unsupportedKeywords(tool.inputSchema ?? {})))];
  if (unsupported.length > 0) {
    // stderr only: stdout carries the protocol.
    console.error(`stub-server: the catalog uses schema keywords the check ignores: ${unsupported.join(", ")}`);
  }
  const stub = createStub(catalogProfile, fixtures, record);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })}\n`);
      return;
    }
    let answer;
    try {
      answer = stub.handle(message);
    } catch (error) {
      // Stay up: a crash would turn every later call into a dropped call.
      const text = error instanceof Error ? error.message : String(error);
      record({ event: "stub_error", method: message?.method ?? null, message: text });
      answer = message?.id === undefined ? undefined : { jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `Evaluation stub error: ${text}` } };
    }
    if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
