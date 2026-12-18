import { generateKeyPairSync, createSign } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/**
 * Tests that run inside the Workers runtime (workerd, through Miniflare), with
 * the bindings and compatibility settings of wrangler.jsonc. Every outbound
 * request goes to the local stand-in below: nothing reaches JobNimbus,
 * Cloudflare or any other host, and the D1 database is a local, empty copy
 * with the migrations applied. Mock credentials only.
 */

/**
 * Miniflare would otherwise download https://workers.cloudflare.com/cf.json (the request.cf
 * object, with the developer's own network location) and cache it in node_modules/.mf. This
 * plugin passes no `cf` option to Miniflare, so the switch is its environment variable, read in
 * this process: Miniflare then uses its fixed fallback object and makes no request.
 */
process.env.CLOUDFLARE_CF_FETCH_ENABLED = "false";

const OIDC_DISCOVERY = "/.well-known/openid-configuration";

/**
 * Invented Client ID Metadata Documents (tests/workers/cimd.test.ts). Each path of
 * this host is one client: its client_id is the document's own URL. Every document says "Claude",
 * so a test can show that the consent page's verified identity is this host, never the name.
 * `no-store` keeps each fetch out of the Cache API. A test that needs a document no other test has
 * fetched (the provider may keep a copy of a fetched document in KV) uses a path with its own
 * random id: /switch/<id>.json serves a valid document until the test sends
 * GET https://cimd.example/__fail/<status>/<id>, and from then on answers that status;
 * /evil/<id>.json lists only a redirect that is not on the allowlist.
 */
const CIMD_HOST = "cimd.example";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const failing = new Map<string, number>();

/**
 * The ES256 key of the invented private_key_jwt app (/private-key-jwt.json, shaped like ChatGPT's
 * document: methods none and private_key_jwt, an inline jwks). Its private half reaches the tests
 * as the TEST_CIMD_SIGNING_JWK binding, so they can sign client assertions. Made for each run.
 */
const APP_KID = "invented-app-key";
const appKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
const APP_PUBLIC_JWK = { ...appKey.publicKey.export({ format: "jwk" }), kid: APP_KID, alg: "ES256", use: "sig" };
const APP_PRIVATE_JWK = { ...appKey.privateKey.export({ format: "jwk" }), kid: APP_KID, alg: "ES256" };

/**
 * The RS256 key of the invented Cloudflare Access issuer: its token endpoint answers any code with
 * an ID token for reader@summit-roofing.example whose nonce is the code itself (a test that begins the
 * upstream sign-in chooses the nonce, then sends it as the code), so a test can reach the end of
 * /callback. Made for each run.
 */
const ACCESS_KID = "invented-access-key";
const accessKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

function accessIdToken(issuer: string, nonce: string): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: "RS256", kid: ACCESS_KID, typ: "JWT" })}.${encode({
    iss: issuer,
    aud: "test-client-id",
    sub: "invented-subject",
    email: "reader@summit-roofing.example",
    nonce,
    iat: now,
    exp: now + 300,
  })}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(accessKey.privateKey).toString("base64url")}`;
}

function cimdDocument(url: URL): Response {
  const document = (redirectUris: string[], clientId = url.href) =>
    Response.json(
      {
        client_id: clientId,
        client_name: "Claude",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  const control = /^\/__fail\/(\d{3})\/([\w-]+)$/.exec(url.pathname);
  if (control) {
    failing.set(control[2]!, Number(control[1]));
    return new Response("switched");
  }
  const switched = /^\/switch\/([\w-]+)\.json$/.exec(url.pathname);
  if (switched) {
    const status = failing.get(switched[1]!);
    return status ? new Response("failing", { status }) : document([CLAUDE_CALLBACK]);
  }
  if (/^\/evil\/[\w-]+\.json$/.test(url.pathname)) return document(["https://evil.example/cb"]);
  switch (url.pathname) {
    case "/private-key-jwt.json":
      return Response.json(
        {
          client_id: url.href,
          client_name: "Claude",
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
          token_endpoint_auth_method: "private_key_jwt",
          jwks: { keys: [APP_PUBLIC_JWK] },
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    case "/allowed.json":
      return document([CLAUDE_CALLBACK]);
    case "/disallowed.json":
      return document(["https://evil.example/cb"]);
    case "/mixed.json":
      return document([CLAUDE_CALLBACK, "https://evil.example/cb"]);
    case "/loopback.json":
      return document(["http://localhost/callback", "http://127.0.0.1/callback"]);
    case "/other-client-id.json":
      return document([CLAUDE_CALLBACK], `${url.origin}/allowed.json`);
    case "/not-json.json":
      return new Response("not a document", { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    case "/redirects.json":
      return new Response(null, { status: 302, headers: { Location: `${url.origin}/allowed.json` } });
    case "/forbidden.json":
      return new Response("forbidden", { status: 403 });
    case "/down.json":
      return new Response("unavailable", { status: 503 });
    default:
      return new Response("not found", { status: 410 });
  }
}

/**
 * Invented JobNimbus responses; an invented Cloudflare Access issuer (OIDC discovery, so the
 * consent page's Allow can be followed to the Access sign-in redirect, plus the token endpoint
 * and signing keys above, so /callback can finish); and invented CIMD documents. Any other
 * outbound request fails the test.
 */
async function outbound(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === "files.jobnimbus.com" && request.method === "GET") {
    // The signed link of an invented job file: like JobNimbus signed links, it works only without the API key.
    if (request.headers.get("authorization") !== null) return new Response("unexpected key", { status: 400 });
    const file = new Uint8Array(2_097_152).fill(0x61);
    file.set(new TextEncoder().encode("%PDF-1.4\n"), 0);
    // Half the file, then silence.
    if (url.pathname === "/stalled") return new Response(new ReadableStream({ start: (controller) => controller.enqueue(file.slice(0, 1_048_576)) }), { headers: { "Content-Length": "2097152" } });
    // The real host always declares the length, so the Worker reads the body natively.
    return new Response(file, { headers: { "Content-Type": "application/pdf", "Content-Length": "2097152" } });
  }
  if (url.hostname.endsWith(".cloudflareaccess.com") && url.pathname.endsWith(OIDC_DISCOVERY)) {
    const issuer = `${url.origin}${url.pathname.slice(0, -OIDC_DISCOVERY.length)}`;
    return Response.json({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
  }
  if (url.hostname.endsWith(".cloudflareaccess.com") && url.pathname.endsWith("/jwks") && request.method === "GET") {
    return Response.json({ keys: [{ ...accessKey.publicKey.export({ format: "jwk" }), kid: ACCESS_KID, alg: "RS256", use: "sig" }] });
  }
  if (url.hostname.endsWith(".cloudflareaccess.com") && url.pathname.endsWith("/token") && request.method === "POST") {
    const form = new URLSearchParams(await request.text());
    const code = form.get("code");
    if (form.get("grant_type") !== "authorization_code" || !code) return Response.json({ error: "invalid_request" }, { status: 400 });
    return Response.json({ id_token: accessIdToken(`${url.origin}${url.pathname.slice(0, -"/token".length)}`, code) });
  }
  if (url.protocol === "https:" && url.hostname === CIMD_HOST && request.method === "GET") {
    return cimdDocument(url);
  }
  if (url.hostname !== "app.jobnimbus.com") {
    return new Response(`unexpected outbound host ${url.hostname}`, { status: 599 });
  }
  if (request.headers.get("authorization") !== "Bearer test-key-workers-runtime") {
    return new Response("{}", { status: 401 });
  }
  if (request.method === "GET" && url.pathname === "/api1/jobs/job-invented-1") {
    return Response.json({
      jnid: "job-invented-1",
      number: "1001",
      name: "Invented Test Job",
      record_type_name: "Retail",
      status_name: "Lead",
      is_active: true,
      date_created: 1_760_000_000,
    });
  }
  if (request.method === "GET" && url.pathname === "/api1/files") {
    const wanted = (JSON.parse(url.searchParams.get("filter") ?? "{}") as { must?: { term?: { jnid?: string } }[] }).must?.find((rule) => rule.term?.jnid)?.term?.jnid;
    return Response.json({ count: 1, files: [{ jnid: wanted, filename: "Invented permit.pdf", content_type: "application/pdf", size: 2_097_152, record_type_name: "Permit", is_private: false, is_active: true, date_created: 1_760_000_000, primary: { id: "job-invented-1", type: "job" } }] });
  }
  if (request.method === "GET" && url.pathname.startsWith("/api1/files/")) {
    return new Response(null, { status: 302, headers: { Location: `https://files.jobnimbus.com/${url.pathname.slice("/api1/files/".length)}?Signature=invented` } });
  }
  if (request.method === "GET" && url.pathname === "/api1/jobs/redirected") {
    return new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } });
  }
  return new Response("{}", { status: 404 });
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            JOBNIMBUS_API_KEY: "test-key-workers-runtime",
            USER_ROLES: JSON.stringify({ "reader@summit-roofing.example": "readonly", "ops@summit-roofing.example": "ops" }),
            ACCESS_CLIENT_ID: "test-client-id",
            ACCESS_CLIENT_SECRET: "test-client-secret",
            CONSENT_SECRET: "test-consent-secret-0123456789abcdef",
            BUILD_COMMIT: "testsha",
            TEST_CIMD_SIGNING_JWK: JSON.stringify(APP_PRIVATE_JWK),
          },
          outboundService: outbound,
          // An empty database of its own for tests/workers/migrations.test.ts, which drops and rebuilds its tables.
          d1Databases: { MIGRATION_TEST_DB: "migration-test-db" },
        },
      }),
    ],
    test: {
      include: ["tests/workers/**/*.test.ts"],
    },
  };
});
