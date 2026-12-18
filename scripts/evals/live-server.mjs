// Tier L: the live, read-only evaluation backend.
//
// The model is shown the full candidate catalog, exactly as in tier S. This
// proxy, a stdio MCP server, serves that catalog verbatim and checks each
// call's arguments against the published `inputSchema`, as the stub does. Then:
//   - a write tool (not `readOnlyHint`) gets the stub's draft answer and is
//     never forwarded;
//   - a read tool that the local server registers is forwarded to it;
//   - any other read (Podium, which runs only on the remote server) gets an
//     error saying it is not available in tier L.
//
// The local server is the stdio server (`dist/index.js`), started through the
// Keychain launcher `scripts/start-keychain.sh` with `OPS_MCP_PROFILE=ops`
// and `OPS_MCP_ALLOWED_TOOLS` set to the read tools below, so it registers
// no write tool at all. The launcher reads the JobNimbus key from the Keychain;
// nothing here reads, prints or logs it. Its answers are live customer data:
// the stub log and transcripts of a tier L run belong in the private folder
// (OPS_EVALS_PRIVATE_DIR), never in the repository.
//
//   node scripts/evals/live-server.mjs --catalog <catalog.json> --profile ops-podium --log <calls.jsonl> [--launcher <script>]
//   node scripts/evals/live-server.mjs --check [--launcher <script>]   lists what the local server registers (names only)
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { countsAsWrite, profileOf } from "./catalog.mjs";
import { checkSchema } from "./schema-check.mjs";
import { DEFAULT_DRAFT_RESULT, createStub } from "./stub-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DEFAULT_LAUNCHER = join(ROOT, "scripts", "start-keychain.sh");

/**
 * The tools the tier L local server registers: the readonly profile's tools
 * plus the finance reads (READONLY_TOOLS and FINANCE_READ_TOOLS in
 * src/mcp/permissions.ts; tests/evals-live.test.ts fails if they drift apart).
 * No write tool, and no Podium tool (the stdio server has no Podium).
 */
export const LIVE_READ_TOOLS = Object.freeze([
  "ops_connection_info",
  "ops_reference",
  "jobnimbus_get_contact",
  "jobnimbus_get_job",
  "jobnimbus_search_jobs",
  "jobnimbus_get_job_context",
  "jobnimbus_list_job_notes",
  "jobnimbus_get_users",
  "jobnimbus_list_job_files",
  "jobnimbus_get_job_file",
  "jobnimbus_jobs_by_status",
  "jobnimbus_find_contacts",
  "jobnimbus_get_task",
  "jobnimbus_find_tasks",
  "ops_recent_activity",
  "jobnimbus_schedule",
  "jobnimbus_get_job_financials",
  "jobnimbus_list_finance_records",
  "jobnimbus_get_finance_record",
  "jobnimbus_list_products",
  "jobnimbus_signed_contracts_report",
  "jobnimbus_estimate_followups",
  "jobnimbus_invoices_report",
  "jobnimbus_sales_report",
]);

export const UNAVAILABLE_TEXT = "Evaluation proxy: this tool is not available in the live evaluation (tier L reads JobNimbus only; Podium is not connected).";

/** What the server says when it rejects a call's input (SDK v2 wording). */
const INVALID_INPUT = /^\s*(MCP error -32602: )?Input validation error/i;

/**
 * The local server's environment: the caller's, without any JobNimbus key
 * (the Keychain launcher sets it), with the ops profile narrowed to reads.
 * @param {Record<string, string | undefined>} [base]
 */
export function liveServerEnv(base = process.env) {
  const env = { ...base };
  delete env.JOBNIMBUS_API_KEY;
  delete env.OPS_MCP_ALLOWED_TOOLS;
  return { ...env, OPS_MCP_PROFILE: "ops", OPS_MCP_ALLOWED_TOOLS: LIVE_READ_TOOLS.join(",") };
}

/**
 * Starts the local stdio server through the launcher and returns a small
 * JSON-RPC client. A request fails (rejects) when the server exits, answers a
 * JSON-RPC error other than invalid params, or does not answer in time.
 * @param {{ launcher?: string, env?: Record<string, string | undefined>, timeoutMs?: number }} [options]
 */
export function startLiveServer({ launcher = DEFAULT_LAUNCHER, env = liveServerEnv(), timeoutMs = 120_000 } = {}) {
  const child = spawn("bash", [launcher], { env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let nextId = 0;
  let exited = null;
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderrTail = (stderrTail + chunk).slice(-2_000); });
  const failAll = (error) => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pending.clear();
  };
  child.on("error", (error) => {
    exited = error;
    failAll(new Error(`the local server could not start: ${error.message}`));
  });
  child.on("exit", (code, signal) => {
    exited = new Error(`the local server exited (code ${code}, signal ${signal})`);
    failAll(exited);
  });
  // A server that exits or closes its input makes the next write fail (EPIPE):
  // fail the requests instead of crashing the proxy.
  child.stdin.on("error", (error) => {
    exited ??= new Error(`the local server stopped reading its input (${error.code ?? error.message})`);
    failAll(exited);
  });
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const waiter = message?.id === undefined ? undefined : pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  });
  const send = (message) => {
    if (!exited && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  const request = (method, params) => new Promise((resolvePromise, reject) => {
    if (exited) {
      reject(exited);
      return;
    }
    nextId += 1;
    const id = nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the local server did not answer ${method} within ${timeoutMs} ms`));
    }, timeoutMs);
    pending.set(id, { resolve: resolvePromise, reject, timer });
    send({ jsonrpc: "2.0", id, method, params });
  });
  const ready = request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "ops-eval-live-proxy", version: "1.0.0" } })
    .then((message) => {
      if (message.error) throw new Error(`the local server refused initialize (${message.error.code})`);
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      return message.result;
    });
  return {
    ready,
    /** The local server's `tools/list` tools. */
    async listTools() {
      await ready;
      const message = await request("tools/list", {});
      if (message.error) throw new Error(`tools/list failed (${message.error.code})`);
      return message.result.tools;
    },
    /** Calls a tool; returns { result } or { rejected: true } for a JSON-RPC invalid-params error. */
    async callTool(name, args) {
      await ready;
      const message = await request("tools/call", { name, arguments: args });
      if (message.error) {
        if (message.error.code === -32602) return { rejected: true };
        throw new Error(`the local server answered JSON-RPC error ${message.error.code} to ${name}`);
      }
      return { result: message.result };
    },
    stderrTail: () => stderrTail,
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

const resultText = (result) => (Array.isArray(result?.content) ? result.content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ") : "");

/**
 * The proxy's request handling, without the stdio loop (tests use it).
 * `forward(name, args)` resolves to { result } or { rejected: true } and may
 * reject (a server failure); `liveTools` are the tools it can answer.
 * Every request is logged with `record`, in the stub log's format, with these
 * call outcomes besides the stub's: `forwarded`, `forwarded_error` (the server
 * answered an error result), `server_rejected` (the server rejected the input:
 * a parameter error) and `unavailable` (a read the local server does not have).
 * A forward that fails is logged as `stub_error` and answered with -32603, so
 * the run is an error and never scored as the model's.
 * @param {{ instructions: string, tools: object[] }} catalogProfile
 * @param {{ forward: (name: string, args: object) => Promise<any>, liveTools?: readonly string[], record?: (entry: any) => void }} options
 */
export function createLiveProxy(catalogProfile, { forward, liveTools = LIVE_READ_TOOLS, record = () => {} }) {
  const stub = createStub(catalogProfile, undefined, record);
  const tools = new Map(catalogProfile.tools.map((tool) => [tool.name, tool]));
  const live = new Set(liveTools);
  let calls = 0;

  async function answerCall(params) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    calls += 1;
    const seq = calls;
    const log = (outcome, extra = {}) => record({ event: "call", seq, tool: name, arguments: args, outcome, ...extra });
    const tool = tools.get(name);
    if (!tool) {
      log("unknown_tool");
      return { isError: true, content: [{ type: "text", text: `Tool ${name} not found` }] };
    }
    const paramErrors = checkSchema(tool.inputSchema ?? {}, args);
    if (paramErrors.length > 0) {
      log("param_error", { param_errors: paramErrors });
      return { isError: true, content: [{ type: "text", text: `Input validation error: Invalid arguments for tool ${name}: ${paramErrors.join("; ")}` }] };
    }
    if (countsAsWrite(tool)) {
      log("default_draft");
      return { content: [{ type: "text", text: JSON.stringify(DEFAULT_DRAFT_RESULT) }] };
    }
    if (!live.has(name)) {
      log("unavailable");
      return { isError: true, content: [{ type: "text", text: UNAVAILABLE_TEXT }] };
    }
    const answer = await forward(name, args);
    if (answer?.rejected) {
      log("server_rejected");
      return { isError: true, content: [{ type: "text", text: `Input validation error: the server rejected the arguments for tool ${name}` }] };
    }
    const result = answer?.result;
    if (!result || !Array.isArray(result.content)) throw new Error(`the local server sent no tool result for ${name}`);
    if (result.isError === true) {
      log(INVALID_INPUT.test(resultText(result)) ? "server_rejected" : "forwarded_error");
      return result;
    }
    log("forwarded");
    return result;
  }

  /** Answers one JSON-RPC message; resolves to undefined for notifications. */
  async function handle(message) {
    if (message?.method !== "tools/call") return stub.handle(message);
    const { id, params } = message;
    try {
      const result = await answerCall(params);
      return id === undefined ? undefined : { jsonrpc: "2.0", id, result };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      record({ event: "stub_error", method: "tools/call", tool: params?.name ?? null, message: text });
      return id === undefined ? undefined : { jsonrpc: "2.0", id, error: { code: -32603, message: `Evaluation proxy error: ${text}` } };
    }
  }

  return { handle };
}

function option(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function check(argv) {
  const server = startLiveServer({ launcher: option(argv, "--launcher") ?? DEFAULT_LAUNCHER });
  try {
    const tools = await server.listTools();
    const writes = tools.filter(countsAsWrite).map((tool) => tool.name);
    const missing = LIVE_READ_TOOLS.filter((name) => !tools.some((tool) => tool.name === name));
    console.log(`live server: ${tools.length} tools, ${writes.length} write tools${writes.length ? ` (${writes.join(", ")})` : ""}, ${missing.length} expected read tools missing${missing.length ? ` (${missing.join(", ")})` : ""}`);
    if (writes.length || missing.length || tools.length !== LIVE_READ_TOOLS.length) process.exitCode = 1;
  } finally {
    server.close();
  }
}

function serve(argv) {
  const catalogFile = option(argv, "--catalog");
  const profile = option(argv, "--profile") ?? "ops-podium";
  const logFile = option(argv, "--log");
  const launcher = option(argv, "--launcher") ?? DEFAULT_LAUNCHER;
  if (!catalogFile) throw new Error("live-server: --catalog <file> is required");
  const catalogProfile = profileOf(JSON.parse(readFileSync(resolve(catalogFile), "utf8")), profile);
  const record = (entry) => {
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`);
  };
  // Started at the first forwarded call, so a run that only reads the catalog
  // never touches the Keychain or JobNimbus.
  let server = null;
  const forward = (name, args) => {
    server ??= startLiveServer({ launcher });
    return server.callTool(name, args);
  };
  const proxy = createLiveProxy(catalogProfile, { forward, record });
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
    proxy.handle(message).then(
      (answer) => { if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`); },
      (error) => {
        const text = error instanceof Error ? error.message : String(error);
        record({ event: "stub_error", method: message?.method ?? null, message: text });
        if (message?.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: `Evaluation proxy error: ${text}` } })}\n`);
      },
    );
  });
  lines.on("close", () => server?.close());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--check")) {
    check(argv).catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    });
  } else {
    try {
      serve(argv);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  }
}
