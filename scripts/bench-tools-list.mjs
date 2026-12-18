// Measures what one remote MCP request costs the server, the way the Worker
// serves it: a new server for every HTTP request (stateless), routed by
// protocol era exactly as src/remote/mcp-handler.ts does (serveMcpRequest).
// 2025-era requests (`initialize`, `tools/list`) go to the Streamable HTTP
// transport; 2026-07-28 requests (`server/discover`, `tools/list` with the
// `_meta` envelope) go to the SDK's createMcpHandler.
// No network and no credentials: JobNimbus gets a fake key and a fetch that
// refuses every call, and Podium is a client with the default scopes whose
// token store and fetch are never used (listing tools makes no API call).
//
// Run from the repository root:
//   pnpm exec tsx scripts/bench-tools-list.mjs
// Optional: BENCH_RUNS=50 (default 20).
//
// It prints, per profile, the median milliseconds of each request (wall time
// on this machine, which is CPU time here: nothing waits on I/O), the first
// 2025 tools/list request apart (the one that builds the list), and the size
// of the 2025 tools/list answer.
import { performance } from "node:perf_hooks";
import { loadConfig } from "../src/config.ts";
import { serveMcpRequest } from "../src/remote/mcp-handler.ts";
import { createServer } from "../src/server.ts";
import { PodiumClient } from "../src/podium/client.ts";
import { DEFAULT_PODIUM_SCOPES } from "../src/remote/podium-routes.ts";

const RUNS = Math.max(1, Number.parseInt(process.env.BENCH_RUNS ?? "20", 10) || 20);

const refuseFetch = async () => {
  throw new Error("bench: no network");
};

function fakePodium() {
  const unused = () => {
    throw new Error("bench: Podium is not called while listing tools");
  };
  return new PodiumClient({
    tokens: { accessToken: unused },
    store: { load: unused },
    fetchImplementation: refuseFetch,
    timeoutMs: 10_000,
    maxResponseBytes: 1_048_576,
    scopes: DEFAULT_PODIUM_SCOPES.split(/\s+/),
  });
}

function config(profile) {
  const value = loadConfig({ JOBNIMBUS_API_KEY: "bench-fake-key-never-sent", OPS_MCP_PROFILE: profile });
  value.transport = "streamable-http";
  return value;
}

const PROFILES = [
  { label: "readonly", config: config("readonly"), podium: () => undefined },
  { label: "ops", config: config("ops"), podium: () => undefined },
  { label: "ops with Podium", config: config("ops"), podium: fakePodium },
];

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "bench", version: "1.0.0" } },
};
const TOOLS_LIST = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

const MODERN = "2026-07-28";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "bench", version: "1.0.0" },
};
const modern = (id, method) => ({ jsonrpc: "2.0", id, method, params: { _meta: ENVELOPE } });
const DISCOVER = modern(3, "server/discover");
const MODERN_TOOLS_LIST = modern(4, "tools/list");

const noLog = () => undefined;

/** Body and headers of each message, prepared once, outside the timed requests. */
const prepared = new Map();
function wire(message) {
  let value = prepared.get(message);
  if (!value) {
    const body = JSON.stringify(message);
    const era = message.params?._meta ? { "MCP-Protocol-Version": MODERN, "Mcp-Method": message.method } : {};
    // HTTP clients declare the length; Node's Request does not add it by itself.
    const length = String(new TextEncoder().encode(body).length);
    value = { body, headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": length, ...era } };
    prepared.set(message, value);
  }
  return value;
}
for (const message of [INITIALIZE, TOOLS_LIST, DISCOVER, MODERN_TOOLS_LIST]) wire(message);

/** One HTTP request on a new server, routed as src/remote/mcp-handler.ts routes it. */
async function serve(profile, message) {
  const { body, headers } = wire(message);
  const response = await serveMcpRequest(
    new Request("https://bench.invalid/mcp", { method: "POST", headers, body }),
    () => createServer(profile.config, refuseFetch, undefined, profile.podium()),
    noLog,
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`bench: ${message.method} answered HTTP ${response.status}: ${text.slice(0, 200)}`);
  return text;
}

async function timed(profile, message) {
  const start = performance.now();
  const text = await serve(profile, message);
  return { ms: performance.now() - start, text };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const round = (ms) => Math.round(ms * 100) / 100;

const rows = [];
for (const profile of PROFILES) {
  const initialize = [];
  const list = [];
  const discover = [];
  const modernList = [];
  let bytes = 0;
  let tools = 0;
  // The 2025 loop first, then the 2026-07-28 loop, so neither era's numbers
  // include the other's requests.
  for (let run = 0; run < RUNS; run += 1) {
    initialize.push((await timed(profile, INITIALIZE)).ms);
    const answer = await timed(profile, TOOLS_LIST);
    list.push(answer.ms);
    bytes = new TextEncoder().encode(answer.text).length;
    tools = JSON.parse(answer.text).result.tools.length;
  }
  for (let run = 0; run < RUNS; run += 1) {
    discover.push((await timed(profile, DISCOVER)).ms);
    const answer = await timed(profile, MODERN_TOOLS_LIST);
    if (JSON.parse(answer.text).result.tools.length !== tools) throw new Error("bench: the two eras listed different tools");
    modernList.push(answer.ms);
  }
  rows.push({
    profile: profile.label,
    tools,
    "initialize median ms": round(median(initialize)),
    "tools/list first ms": round(list[0]),
    "tools/list median ms": round(median(list)),
    "tools/list repeated median ms": round(median(list.slice(1).length ? list.slice(1) : list)),
    "tools/list bytes": bytes,
    "2026 discover median ms": round(median(discover)),
    "2026 tools/list median ms": round(median(modernList)),
  });
}

console.log(`bench-tools-list: ${RUNS} runs per profile, Node ${process.version}`);
console.table(rows);
