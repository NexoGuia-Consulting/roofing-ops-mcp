import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { oauthOptions } from "../../src/remote/worker.js";

/**
 * Protocol conformance of the deployed entry point, in the Workers
 * runtime: a coworker signs in through the real OAuth provider (authorization
 * code, then the token endpoint), and every /mcp request below carries that
 * token through the provider into the Worker's handler. 2026-07-28 requests go
 * to the SDK's createMcpHandler; 2025-era requests stay on the JSON transport.
 * JobNimbus is the invented stand-in of vitest.workers.config.ts.
 */

const MODERN = "2026-07-28";
const ORIGIN = new URL(env.PUBLIC_URL).origin;
const MCP_URL = `${ORIGIN}/mcp`;
const REDIRECT = "https://client.example/callback";
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "conformance", version: "1" },
};

let token = "";

async function signIn(email: string): Promise<string> {
  const helpers = getOAuthApi(oauthOptions(env), env);
  const client = await helpers.createClient({
    redirectUris: [REDIRECT],
    tokenEndpointAuthMethod: "client_secret_basic",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
  const authorize = new URL(`${ORIGIN}/authorize`);
  authorize.search = new URLSearchParams({ response_type: "code", client_id: client.clientId, redirect_uri: REDIRECT, scope: "mcp", state: "s" }).toString();
  const { redirectTo } = await helpers.completeAuthorization({
    request: await helpers.parseAuthRequest(new Request(authorize)),
    userId: email,
    metadata: {},
    scope: ["mcp"],
    props: { email, name: null },
  });
  const response = await SELF.fetch(`${ORIGIN}/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}`,
    },
    body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(redirectTo).searchParams.get("code") ?? "", redirect_uri: REDIRECT }).toString(),
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
}

function post(body: unknown, headers: Record<string, string> = {}, bearer: string | null = token): Promise<Response> {
  return SELF.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** A 2026-07-28 request: the `_meta` envelope and the matching standard headers. */
function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, bearer: string | null = token) {
  const name: Record<string, string> = method === "tools/call" && typeof params.name === "string" ? { "Mcp-Name": params.name } : {};
  return post(
    { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: ENVELOPE } },
    { "MCP-Protocol-Version": MODERN, "Mcp-Method": method, ...name, ...headers },
    bearer,
  );
}

type Result = Record<string, unknown> & { resultType?: string; ttlMs?: number; cacheScope?: string; _meta?: Record<string, unknown> };

async function result(response: Response): Promise<Result> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const body = (await response.json()) as { result?: Result; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result!;
}

async function rpcError(response: Response): Promise<{ code: number; message: string; data?: Record<string, unknown> }> {
  const body = (await response.json()) as { error: { code: number; message: string; data?: Record<string, unknown> } };
  return body.error;
}

/** Records every JSON-RPC request a client sends, so a test can check what went on the wire. */
function recordingFetch(sent: Record<string, unknown>[]) {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    request.headers.set("Authorization", `Bearer ${token}`);
    if (request.method === "POST") sent.push(JSON.parse(await request.clone().text()) as Record<string, unknown>);
    return SELF.fetch(request);
  };
}

const toolNames = (value: Result) => (value.tools as { name: string }[]).map((tool) => tool.name);

describe("MCP protocol conformance through the deployed entry point", () => {
  beforeAll(async () => {
    token = await signIn("reader@summit-roofing.example");
  });

  it("refuses a request without a token with the same 401 and WWW-Authenticate in both eras", async () => {
    const legacy = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, {}, null);
    const current = await modern("tools/list", {}, {}, null);
    expect(legacy.status).toBe(401);
    expect(current.status).toBe(401);
    const challenge = legacy.headers.get("WWW-Authenticate");
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(current.headers.get("WWW-Authenticate")).toBe(challenge);
  });

  it("server/discover returns the versions, capabilities and server identity", async () => {
    const discover = await result(await modern("server/discover"));
    expect(discover.supportedVersions).toEqual([MODERN]);
    expect(discover.capabilities).toEqual({ tools: { listChanged: true } });
    expect(typeof discover.instructions).toBe("string");
    expect(discover._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "roofing-ops-mcp", version: expect.any(String) });
    expect(discover).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
  });

  it("answers an unsupported protocol version with -32022 and the supported list", async () => {
    const response = await post(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } },
      { "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list" },
    );
    expect(response.status).toBe(400);
    expect(await rpcError(response)).toMatchObject({ code: -32022, data: { supported: [MODERN] } });
  });

  it("answers Mcp-Method or Mcp-Name headers that do not match the body with -32020", async () => {
    const method = await modern("tools/list", {}, { "Mcp-Method": "tools/call" });
    expect(method.status).toBe(400);
    expect((await rpcError(method)).code).toBe(-32020);

    const name = await modern("tools/call", { name: "ops_connection_info", arguments: {} }, { "Mcp-Name": "ops_reference" });
    expect(name.status).toBe(400);
    expect((await rpcError(name)).code).toBe(-32020);
  });

  it("marks tools/list private and uncached, and lists the tools in the same order every time and in both eras", async () => {
    const first = await result(await modern("tools/list"));
    const second = await result(await modern("tools/list"));
    expect(first).toMatchObject({ resultType: "complete", ttlMs: 0, cacheScope: "private" });
    expect(toolNames(first)).toHaveLength(16);
    expect(toolNames(second)).toEqual(toolNames(first));

    const legacy = await result(await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    expect(toolNames(legacy)).toEqual(toolNames(first));
    expect(legacy).not.toHaveProperty("ttlMs");
    expect(legacy).not.toHaveProperty("cacheScope");
    expect(legacy).not.toHaveProperty("resultType");
  });

  it("gives every 2026-07-28 result a resultType and the server identity", async () => {
    const answers = [
      await result(await modern("server/discover")),
      await result(await modern("tools/list")),
      await result(await modern("tools/call", { name: "ops_connection_info", arguments: {} })),
      await result(await modern("tools/call", { name: "jobnimbus_get_job", arguments: { jnid: "job-invented-1" } })),
    ];
    for (const answer of answers) {
      expect(answer.resultType).toBe("complete");
      expect(answer._meta?.["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "roofing-ops-mcp" });
    }
  });

  it("2025-11-25 end to end: initialize, tools/list and a read tool", async () => {
    const sent: Record<string, unknown>[] = [];
    const client = new Client({ name: "conformance-2025", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { fetch: recordingFetch(sent) }));
    try {
      expect(client.getProtocolEra()).toBe("legacy");
      expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
      expect(sent[0]).toMatchObject({ method: "initialize", params: { protocolVersion: "2025-11-25" } });
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(16);
      const read = await client.callTool({ name: "jobnimbus_get_job", arguments: { jnid: "job-invented-1" } });
      expect(read.isError).toBeFalsy();
      expect(JSON.stringify(read.content)).toContain("Invented Test Job");
      expect(sent.some((message) => message.method === "server/discover")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("2026-07-28 end to end: server/discover, tools/list and a read tool, each request with its _meta", async () => {
    const sent: Record<string, unknown>[] = [];
    const client = new Client({ name: "conformance-2026", version: "1" }, { versionNegotiation: { mode: { pin: MODERN } } });
    await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { fetch: recordingFetch(sent) }));
    try {
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(16);
      const read = await client.callTool({ name: "jobnimbus_get_job", arguments: { jnid: "job-invented-1" } });
      expect(read.isError).toBeFalsy();
      expect(JSON.stringify(read.content)).toContain("Invented Test Job");
      expect(sent.map((message) => message.method)).toEqual(expect.arrayContaining(["server/discover", "tools/list", "tools/call"]));
      expect(sent.some((message) => message.method === "initialize")).toBe(false);
      for (const message of sent) {
        const meta = (message.params as { _meta?: Record<string, unknown> } | undefined)?._meta;
        expect(meta?.["io.modelcontextprotocol/protocolVersion"], String(message.method)).toBe(MODERN);
      }
    } finally {
      await client.close();
    }
  });

  it("still answers a 2025 initialize with JSON, not an event stream", async () => {
    const response = await post({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
    });
    const answer = await result(response);
    expect(answer.protocolVersion).toBe("2025-11-25");
    expect(answer.serverInfo).toMatchObject({ name: "roofing-ops-mcp" });
  });

  it("still answers GET with 200 and an event stream", async () => {
    const response = await SELF.fetch(MCP_URL, { method: "GET", headers: { Accept: "text/event-stream", Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    await response.body?.cancel();
  });

  it("refuses a signed-in email that is not in USER_ROLES in both eras, with the same message", async () => {
    const strangerToken = await signIn("stranger@summit-roofing.example");
    const legacy = await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, {}, strangerToken);
    const current = await modern("server/discover", {}, {}, strangerToken);
    expect(legacy.status).toBe(403);
    expect(current.status).toBe(403);
    expect(await rpcError(current)).toEqual(await rpcError(legacy));
  });
});
