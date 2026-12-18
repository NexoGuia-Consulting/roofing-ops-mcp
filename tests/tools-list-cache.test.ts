import { McpServer } from "@modelcontextprotocol/server";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { loadConfig, type AppConfig } from "../src/config.js";
import { JobNimbusClient } from "../src/jobnimbus/client.js";
import { registerTools } from "../src/mcp/register-tools.js";
import { PodiumClient } from "../src/podium/client.js";
import { serveMcpRequest } from "../src/remote/mcp-handler.js";
import { DEFAULT_PODIUM_SCOPES } from "../src/remote/podium-routes.js";
import { clearToolsListCache, createServer, TOOLS_LIST_CACHE_LIMIT, toolsListCacheBuilds } from "../src/server.js";

/**
 * The tools/list answer is built once per isolate and
 * kept per profile, tool names and Podium scopes. No API calls: listing tools
 * never reaches JobNimbus or Podium, and the fake fetch fails the test if it
 * is called.
 */

const neverFetch = vi.fn<typeof fetch>(async () => {
  throw new Error("listing tools must not call any API");
});

function config(profile: "readonly" | "ops", allowedTools?: string): AppConfig {
  const value = loadConfig({
    JOBNIMBUS_API_KEY: "tools-list-cache-test-key",
    OPS_MCP_PROFILE: profile,
    ...(allowedTools ? { OPS_MCP_ALLOWED_TOOLS: allowedTools } : {}),
  });
  value.transport = "streamable-http";
  return value;
}

function podium(scopes: readonly string[] = DEFAULT_PODIUM_SCOPES.split(" ")): PodiumClient {
  const unused = () => {
    throw new Error("listing tools must not read Podium tokens");
  };
  return new PodiumClient({
    tokens: { accessToken: unused } as never,
    store: { load: unused } as never,
    fetchImplementation: neverFetch,
    timeoutMs: 1_000,
    maxResponseBytes: 1_048_576,
    scopes,
  });
}

interface Case {
  label: string;
  config: AppConfig;
  podium?: () => PodiumClient;
  count: number;
}

const CASES: Case[] = [
  { label: "readonly", config: config("readonly"), count: 16 },
  { label: "ops", config: config("ops"), count: 34 },
  { label: "ops with Podium", config: config("ops"), podium: () => podium(), count: 52 },
];

const TOOLS_LIST = { jsonrpc: "2.0", id: 7, method: "tools/list", params: {} };

/** One stateless HTTP request on the given server, as src/remote/mcp-handler.ts serves it; returns the raw JSON-RPC answer. */
async function ask(server: McpServer, message: unknown): Promise<{ text: string; body: { result: { tools: { name: string }[] } } }> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(new Request("https://mcp.example/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify(message),
    }));
    expect(response.status).toBe(200);
    const text = await response.text();
    return { text, body: JSON.parse(text) };
  } finally {
    await server.close();
  }
}

/** tools/list through createServer (with the cache). */
function cachedList(item: Case) {
  return ask(createServer(item.config, neverFetch, undefined, item.podium?.()), TOOLS_LIST);
}

/** tools/list straight from the SDK's own handler: same registration, no cache. */
function uncachedList(item: Case) {
  const server = new McpServer({ name: "roofing-ops-mcp", version: "uncached" });
  const podiumClient = item.podium?.();
  const podiumEnabled = Boolean(podiumClient) && item.config.allowedTools.some((name) => name.startsWith("podium_"));
  registerTools(server, new JobNimbusClient(item.config, neverFetch), item.config, podiumEnabled ? podiumClient : undefined);
  return ask(server, TOOLS_LIST);
}

beforeEach(() => {
  clearToolsListCache();
  neverFetch.mockClear();
});

describe("tools/list cache", () => {
  for (const item of CASES) {
    it(`gives the same answer as the SDK without the cache (${item.label}, ${item.count} tools)`, async () => {
      const reference = await uncachedList(item);
      const first = await cachedList(item);
      const second = await cachedList(item);

      expect(reference.body.result.tools).toHaveLength(item.count);
      // Byte for byte: the cached answer is the SDK's own answer.
      expect(first.text).toBe(reference.text);
      expect(second.text).toBe(reference.text);
      expect(toolsListCacheBuilds()).toBe(1);
      expect(neverFetch).not.toHaveBeenCalled();
    });
  }

  it("builds each answer once: a second request for the same profile does not rebuild it", async () => {
    for (const item of CASES) await cachedList(item);
    expect(toolsListCacheBuilds()).toBe(3);

    for (const item of CASES) await cachedList(item);
    for (const item of CASES) await cachedList(item);
    expect(toolsListCacheBuilds()).toBe(3);
  });

  it("keeps different Podium scopes apart", async () => {
    const readOnlyPodium: Case = { label: "ops with read-only Podium", config: config("ops"), podium: () => podium(["read_messages"]), count: 37 };
    const full = await cachedList(CASES[2]!);
    const partial = await cachedList(readOnlyPodium);

    expect(toolsListCacheBuilds()).toBe(2);
    const names = partial.body.result.tools.map((tool) => tool.name);
    expect(names).toHaveLength(37);
    expect(names).toContain("podium_get_conversation");
    expect(names).not.toContain("podium_send_message");
    expect(full.body.result.tools.map((tool) => tool.name)).toContain("podium_send_message");
    expect(partial.text).toBe((await uncachedList(readOnlyPodium)).text);
  });

  it("keeps a narrowed tool list (OPS_MCP_ALLOWED_TOOLS) apart from the full profile", async () => {
    await cachedList(CASES[1]!);
    const narrowed = await cachedList({ label: "ops narrowed", config: config("ops", "ops_connection_info,jobnimbus_get_job"), count: 2 });

    expect(toolsListCacheBuilds()).toBe(2);
    expect(narrowed.body.result.tools.map((tool) => tool.name).sort()).toEqual(["jobnimbus_get_job", "ops_connection_info"]);
  });

  it("keeps the readonly and ops lists apart even for the same tool names", async () => {
    const tools = "ops_connection_info,jobnimbus_get_job";
    await cachedList({ label: "readonly narrowed", config: config("readonly", tools), count: 2 });
    await cachedList({ label: "ops narrowed", config: config("ops", tools), count: 2 });
    expect(toolsListCacheBuilds()).toBe(2);
  });

  it("keeps at most TOOLS_LIST_CACHE_LIMIT answers, dropping the oldest first", async () => {
    const singles = config("ops").allowedTools.filter((name) => !name.startsWith("podium_")).slice(0, TOOLS_LIST_CACHE_LIMIT + 1);
    expect(singles).toHaveLength(TOOLS_LIST_CACHE_LIMIT + 1);
    const single = (name: string): Case => ({ label: name, config: config("ops", name), count: 1 });

    for (const name of singles) await cachedList(single(name));
    expect(toolsListCacheBuilds()).toBe(TOOLS_LIST_CACHE_LIMIT + 1);

    // The newest is still kept; the oldest was dropped and is built again.
    await cachedList(single(singles.at(-1)!));
    expect(toolsListCacheBuilds()).toBe(TOOLS_LIST_CACHE_LIMIT + 1);
    const oldest = await cachedList(single(singles[0]!));
    expect(toolsListCacheBuilds()).toBe(TOOLS_LIST_CACHE_LIMIT + 2);
    expect(oldest.body.result.tools.map((tool) => tool.name)).toEqual([singles[0]]);
  });

  it("still runs tools on a server whose list came from the cache", async () => {
    await cachedList(CASES[0]!);
    await cachedList(CASES[0]!);
    expect(toolsListCacheBuilds()).toBe(1);

    const answer = await ask(createServer(CASES[0]!.config, neverFetch), {
      jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "ops_connection_info", arguments: {} },
    }) as unknown as { body: { result: { isError?: boolean; content: { text: string }[] } } };
    expect(answer.body.result.isError).toBeFalsy();
    expect(JSON.parse(answer.body.result.content[0]!.text).permissions.allowed_tools).toHaveLength(16);
  });

  // toolsListCacheBuilds() must count runs of the SDK's own
  // tools/list handler (the schema conversion), not cache misses, and a hit must be proven
  // not to run that handler without trusting the counter.
  it("serves a cached answer without running the SDK's tools/list handler again", async () => {
    // A tool whose input cannot be turned into JSON Schema: the SDK's tools/list handler
    // fails whenever it runs on a server that has it. (createServer callers never register
    // tools afterwards; this one is added only to observe whether the SDK handler runs.)
    const addUnconvertibleTool = (server: McpServer) =>
      server.registerTool("probe_unconvertible", { inputSchema: { value: z.custom<string>(() => true) } }, async () => ({ content: [] }));

    // Control, on a miss: the SDK handler runs, fails on the probe tool, and nothing is kept.
    const missServer = createServer(CASES[1]!.config, neverFetch);
    addUnconvertibleTool(missServer);
    const miss = await ask(missServer, TOOLS_LIST) as unknown as { body: { error?: { message: string } } };
    expect(miss.body.error?.message).toMatch(/JSON Schema/i);
    expect(toolsListCacheBuilds()).toBe(1);

    const built = await cachedList(CASES[1]!);
    expect(toolsListCacheBuilds()).toBe(2);

    // On a hit: the probe tool is never converted, so the SDK handler did not run.
    const hitServer = createServer(CASES[1]!.config, neverFetch);
    addUnconvertibleTool(hitServer);
    const hit = await ask(hitServer, TOOLS_LIST);
    expect(hit.text).toBe(built.text);
    expect(hit.body.result.tools).toHaveLength(34);
    expect(toolsListCacheBuilds()).toBe(2);
  });

  // Other request handlers and the cache work side by side.
  it("leaves other request handlers alone, including the three-argument setRequestHandler form", async () => {
    const server = createServer(CASES[0]!.config, neverFetch);
    expect(() => server.server.setRequestHandler("test/echo", { params: z.object({ word: z.string() }) }, (params) => ({ echoed: params.word }))).not.toThrow();
    const answer = await ask(server, { jsonrpc: "2.0", id: 7, method: "test/echo", params: { word: "roof" } }) as unknown as { body: { result?: { echoed?: string } } };
    expect(answer.body.result?.echoed).toBe("roof");
    // tools/list still goes through the cache.
    await ask(server, TOOLS_LIST);
    expect(toolsListCacheBuilds()).toBe(1);
  });

  it("returns the names registerTools registered, in the order tools/list gives them", async () => {
    const server = new McpServer({ name: "roofing-ops-mcp", version: "names" });
    const names = registerTools(server, new JobNimbusClient(CASES[2]!.config, neverFetch), CASES[2]!.config, podium());
    const listed = await ask(server, TOOLS_LIST);
    expect(names).toEqual(listed.body.result.tools.map((tool) => tool.name));
  });

  // The cache is SDK middleware (Server.use) and tools are wrapped before
  // registration, so no SDK method is replaced on the server.
  it("replaces no SDK method on the server", () => {
    for (const item of CASES) {
      const server = createServer(item.config, neverFetch, undefined, item.podium?.());
      expect(Object.hasOwn(server, "registerTool"), item.label).toBe(false);
      expect(Object.hasOwn(server.server, "setRequestHandler"), item.label).toBe(false);
      expect(server.registerTool).toBe(McpServer.prototype.registerTool);
    }
  });
});

/**
 * Server.use is marked experimental in SDK 2.5.0. These tests pin the behavior the cache
 * relies on, so an SDK upgrade that changes it fails here and not in production.
 */
describe("Server.use behavior the tools/list cache relies on", () => {
  const MODERN = "2026-07-28";
  const legacyList = () => new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(TOOLS_LIST),
  });
  const modernList = () => new Request("https://mcp.example/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list" },
    body: JSON.stringify({
      ...TOOLS_LIST,
      params: { _meta: {
        "io.modelcontextprotocol/protocolVersion": MODERN,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      } },
    }),
  });
  const quiet = () => {};

  /** A server with the readonly tools, registered before the middleware is added (as createServer does). */
  function serverWith(middleware: Parameters<McpServer["server"]["use"]>[1]): McpServer {
    const server = new McpServer({ name: "roofing-ops-mcp", version: "pin" });
    registerTools(server, new JobNimbusClient(CASES[0]!.config, neverFetch), CASES[0]!.config);
    server.server.use("tools/list", middleware);
    return server;
  }

  it("middleware added after the tools wraps the SDK's tools/list handler and sees the result before the era codec", async () => {
    for (const [era, request] of [["legacy", legacyList], ["modern", modernList]] as const) {
      const seen: Record<string, unknown>[] = [];
      const response = await serveMcpRequest(request(), () => serverWith(async (req, ctx, next) => {
        const result = await next(req, ctx);
        seen.push(result as Record<string, unknown>);
        return result;
      }), quiet);
      expect(response.status, era).toBe(200);
      expect(seen, era).toHaveLength(1);
      // The same era-neutral answer in both eras: no wire-only fields yet.
      expect((seen[0]!.tools as unknown[]).length, era).toBe(16);
      for (const field of ["resultType", "ttlMs", "cacheScope", "_meta"]) expect(seen[0], `${era} ${field}`).not.toHaveProperty(field);
    }
  });

  it("an answer the middleware returns without calling next is encoded for each era", async () => {
    const answer = deepFrozen({ tools: [] });
    const build = () => serverWith(async () => answer);
    const legacy = await (await serveMcpRequest(legacyList(), build, quiet)).json() as { result: Record<string, unknown> };
    const modern = await (await serveMcpRequest(modernList(), build, quiet)).json() as { result: Record<string, unknown> };
    expect(legacy.result).toEqual({ tools: [] });
    expect(modern.result).toMatchObject({ tools: [], resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(modern.result._meta).toHaveProperty(["io.modelcontextprotocol/serverInfo"]);
    // A frozen answer is copied by the codec, never changed.
    expect(answer).toEqual({ tools: [] });
  });

  it("a cached answer served in both eras keeps each era's wire fields, and the cache stays unchanged", async () => {
    const build = () => createServer(CASES[0]!.config, neverFetch);
    const modernFirst = await (await serveMcpRequest(modernList(), build, quiet)).json() as { result: Record<string, unknown> };
    const legacy = await (await serveMcpRequest(legacyList(), build, quiet)).json() as { result: Record<string, unknown> };
    const modernAgain = await (await serveMcpRequest(modernList(), build, quiet)).json() as { result: Record<string, unknown> };
    expect(toolsListCacheBuilds()).toBe(1);
    expect(modernAgain).toEqual(modernFirst);
    expect(modernAgain.result).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(modernAgain.result._meta).toHaveProperty(["io.modelcontextprotocol/serverInfo"]);
    for (const field of ["resultType", "ttlMs", "cacheScope", "_meta"]) expect(legacy.result).not.toHaveProperty(field);
    expect(legacy.result.tools).toEqual(modernAgain.result.tools);
  });
});

function deepFrozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFrozen(child);
  }
  return value;
}
