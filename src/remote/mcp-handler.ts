import {
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  isLegacyRequest,
  PROTOCOL_VERSION_META_KEY,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
  type McpServer,
} from "@modelcontextprotocol/server";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { personLimiter, type RateLimitBinding } from "../rate-limit.js";
import { AuditingJobNimbusClient, recordRateLimited, toolUsageRecorder, type AuditStore } from "./audit.js";
import { createPodiumClient, type PodiumEnv } from "./podium-routes.js";
import { parseRoles, roleFor } from "./roles.js";
import { COMPANY } from "../business/profile.js";

export interface McpHandlerEnv extends Partial<Omit<PodiumEnv, "AUDIT_DB" | "USER_ROLES">> {
  JOBNIMBUS_API_KEY: string;
  USER_ROLES: string;
  AUDIT_DB: AuditStore;
  JOBNIMBUS_TIMEOUT_MS?: string;
  JOBNIMBUS_MAX_RESPONSE_BYTES?: string;
  JOBNIMBUS_MAX_PAGE_SIZE?: string;
  BUILD_COMMIT?: string;
  /** Workers Rate Limiting bindings, one per bucket of per-person limits (wrangler.jsonc). A missing one leaves its bucket unlimited. */
  READ_LIMITER?: RateLimitBinding;
  WRITE_LIMITER?: RateLimitBinding;
  TEXT_LIMITER?: RateLimitBinding;
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

/** The connector's address as the client called it: Claude hashes that exact text, a trailing slash included. */
function connectorUrl(request: Request): string {
  const url = new URL(request.url);
  return `${url.origin}${url.pathname}`;
}

/**
 * Serves one MCP request statelessly for an already authenticated coworker.
 * The profile is resolved from USER_ROLES on every request, so removing or
 * downgrading someone takes effect immediately, without revoking tokens.
 */
export async function handleMcpRequest(
  request: Request,
  env: McpHandlerEnv,
  email: string | undefined,
  // Workers' fetch must not be called with another `this`; wrap it.
  fetchImplementation: typeof fetch = (input, init) => fetch(input, init),
  // ExecutionContext.waitUntil, so usage rows are written after the response.
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<Response> {
  let profile;
  try {
    profile = roleFor(parseRoles(env.USER_ROLES), email);
  } catch {
    return jsonError(500, "Server access list is misconfigured.");
  }
  if (!profile || !email) {
    return jsonError(403, `This account is not authorized to use the ${COMPANY.serverDisplayName}. Ask the administrator to add it.`);
  }

  let config;
  try {
    config = loadConfig({
      JOBNIMBUS_API_KEY: env.JOBNIMBUS_API_KEY,
      JOBNIMBUS_TIMEOUT_MS: env.JOBNIMBUS_TIMEOUT_MS,
      JOBNIMBUS_MAX_RESPONSE_BYTES: env.JOBNIMBUS_MAX_RESPONSE_BYTES,
      JOBNIMBUS_MAX_PAGE_SIZE: env.JOBNIMBUS_MAX_PAGE_SIZE,
      OPS_MCP_PROFILE: profile,
      BUILD_COMMIT: env.BUILD_COMMIT,
    });
  } catch {
    return jsonError(500, "Server configuration is incomplete.");
  }
  config.transport = "streamable-http";

  const person = email.toLowerCase();
  const client = new AuditingJobNimbusClient(config, fetchImplementation, env.AUDIT_DB, person);
  const podium = createPodiumClient(env, person, fetchImplementation);
  const usage = toolUsageRecorder(env.AUDIT_DB, person, waitUntil);
  // Keyed by the verified email in lower case; each bucket has its own binding, so its own count.
  const limiter = personLimiter(
    { read: env.READ_LIMITER, write: env.WRITE_LIMITER, text: env.TEXT_LIMITER },
    person,
    (bucket) => recordRateLimited(env.AUDIT_DB, person, bucket),
  );
  return serveMcpRequest(request, () => createServer(config, fetchImplementation, client, podium, usage, connectorUrl(request), limiter));
}

// ---- Protocol eras ----
//
// 2026-07-28 clients send every request with a `_meta` protocol-version
// envelope and no `initialize`; 2025-era clients (2025-11-25 down to
// 2024-10-07) do not. The SDK's `isLegacyRequest` is the same classification
// `createMcpHandler` runs, so the two can never disagree: 2025-era requests stay
// on the SDK's plain JSON transport, and the rest go to `createMcpHandler` with
// `legacy: "reject"`.
// `legacy: "stateless"` is not used: it answers 2025 requests as SSE and GET
// with 405.

/** One line per routed /mcp request, so Workers Observability shows which protocol each client uses. No customer data. */
export interface McpRequestLogLine {
  event: "mcp_request";
  era: "legacy" | "modern";
  /** YYYY-MM-DD as the client sent it (a 2025 `initialize` body, the `_meta` envelope, or the MCP-Protocol-Version header), "none" or "unrecognized". */
  protocol_version: string;
  /** The JSON-RPC method, "batch", "other" (not a method name), "none" (no JSON-RPC request), or the HTTP method of a request without a body (GET, DELETE). */
  method: string;
}

export type McpRequestLogger = (line: McpRequestLogLine) => void;

/** Workers Observability keeps console output and stores a logged object with its fields. */
const logToConsole: McpRequestLogger = (line) => console.log(line);

const DATE_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const METHOD_NAME = /^[A-Za-z0-9_./-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only a date-shaped version is logged as sent; anything else the client wrote stays out of the log. */
function versionLabel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && DATE_VERSION.test(value) ? value : "unrecognized";
}

function describeRequest(request: Request, body: unknown, legacy: boolean): Omit<McpRequestLogLine, "event" | "era"> {
  const header = versionLabel(request.headers.get("mcp-protocol-version"));
  if (body === undefined) {
    const httpMethod = request.method.toUpperCase();
    return { protocol_version: header ?? "none", method: httpMethod === "POST" ? "none" : httpMethod };
  }
  if (Array.isArray(body)) return { protocol_version: header ?? "none", method: "batch" };
  if (!isRecord(body) || typeof body.method !== "string") return { protocol_version: header ?? "none", method: "none" };
  const params = isRecord(body.params) ? body.params : undefined;
  const sent = legacy
    ? body.method === "initialize" ? params?.protocolVersion : undefined
    : isRecord(params?._meta) ? params._meta[PROTOCOL_VERSION_META_KEY] : undefined;
  return {
    protocol_version: versionLabel(sent) ?? header ?? "none",
    method: METHOD_NAME.test(body.method) ? body.method : "other",
  };
}

/** What the era check and the answering leg get: the request, and its body when it parsed as JSON. */
interface PreparedRequest {
  forward: Request;
  parsedBody?: unknown;
  /** The answer, when reading the body already decided it: the stream failed, or the body passed the limit. */
  answer?: Response;
}

/** An error answer with the SDK's own body and words, as either leg would send it. */
function errorAnswer(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

/**
 * Reads a POST's body once, never a copy (a copy costs CPU on the Workers Free
 * plan, where every request has a tight CPU budget), and parses
 * it. If it parses, neither leg reads it again: each gets `parsedBody`, the
 * SDK's documented option. If it is empty or not JSON, the legs get a request
 * with the same text and answer their usual parse error. A declared
 * Content-Length over the SDK's 4 MiB limit is refused before anything is read,
 * so the request goes on untouched and the leg answers its own 413. A body that
 * passes the limit without declaring it, or whose stream fails, has been read
 * in part, so the answer is given here, with the SDK's words.
 */
async function prepareRequest(request: Request): Promise<PreparedRequest> {
  if (request.method.toUpperCase() !== "POST" || request.body === null) return { forward: request };
  let read: Awaited<ReturnType<typeof readRequestBody>>;
  try {
    read = await readRequestBody(request);
  } catch {
    return { forward: request, answer: errorAnswer(400, -32700, "Parse error: the request body could not be read") };
  }
  if (read.tooLarge) {
    if (!request.bodyUsed) return { forward: request };
    return { forward: request, answer: errorAnswer(413, -32000, `Payload Too Large: Request body must not exceed ${DEFAULT_MAX_REQUEST_BODY_SIZE} bytes`) };
  }
  if (read.text.length > 0) {
    try {
      return { forward: request, parsedBody: JSON.parse(read.text) as unknown };
    } catch {
      // Not JSON: the leg reads the text again and answers its parse error.
    }
  }
  // Decoding drops one leading byte-order mark, and so will the leg's own read:
  // a mark left in the text is doubled so that the leg reads exactly the text
  // it would have read from the original bytes.
  return { forward: new Request(request, { body: read.text.startsWith("\uFEFF") ? `\uFEFF${read.text}` : read.text }) };
}

/**
 * Serves one /mcp request of an authorized coworker on a server built for this
 * request only (`buildServer` is called at most once). The body is parsed once
 * (`prepareRequest`) and handed to the era check and to the leg that answers.
 * The 2025 leg still checks Accept and Content-Type itself; the 2026-07-28 leg
 * (the SDK's createMcpHandler) checks Content-Type only.
 */
export async function serveMcpRequest(
  request: Request,
  buildServer: () => McpServer,
  log: McpRequestLogger = logToConsole,
): Promise<Response> {
  const { forward, parsedBody, answer } = await prepareRequest(request);
  if (answer !== undefined) {
    // isLegacyRequest calls a body it cannot read, or one over the limit, modern.
    log({ event: "mcp_request", era: "modern", ...describeRequest(request, undefined, false) });
    return answer;
  }
  const legacy = await isLegacyRequest(forward, parsedBody);
  log({ event: "mcp_request", era: legacy ? "legacy" : "modern", ...describeRequest(forward, parsedBody, legacy) });
  const options = parsedBody === undefined ? undefined : { parsedBody };

  if (!legacy) {
    // Built per request, like the server: it holds nothing between requests.
    // `responseMode` stays at its default ("auto": one JSON body unless a tool
    // sends a message before its result, which none does; "json" would log a
    // warning on every request).
    const handler = createMcpHandler(() => buildServer(), { legacy: "reject" });
    const response = await handler.fetch(forward, options);
    // A subscriptions/listen gets an event stream fed by this handler's own
    // event bus, which nothing ever publishes to, since nothing is kept between
    // requests. Closing the handler ends that stream at once with its final
    // result, as the SDK does when it can honor no requested notification and
    // as the 2025 GET stream ends when its transport closes. Any other request
    // has its server closed by the SDK after the answer; closing the handler
    // could cut a streamed answer short, so only a listen is closed here.
    if (isRecord(parsedBody) && parsedBody.method === "subscriptions/listen") void handler.close().catch(() => undefined);
    return response;
  }

  const server = buildServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(forward, options);
  } finally {
    // Stateless: nothing outlives the request.
    void server.close().catch(() => undefined);
  }
}
