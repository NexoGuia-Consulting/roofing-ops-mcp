import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OAuthProvider, getOAuthApi, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import { oauthOptions } from "../../src/remote/worker.js";
import type { RemoteEnv } from "../../src/remote/env.js";
import { COMPANY } from "../../src/business/profile.js";

/**
 * Client ID Metadata Documents (CIMD). An app whose client_id is an https URL is
 * identified by the document served at that URL, which the provider fetches (here from the
 * invented documents of vitest.workers.config.ts, host cimd.example). Runs the deployed entry
 * point (the real OAuth provider and the sign-in handler) in the Workers runtime, with the
 * compatibility flags of wrangler.jsonc and the local KV.
 */

const ORIGIN = new URL(env.PUBLIC_URL).origin;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const EVIL = "https://evil.example/cb";
const CIMD = "https://cimd.example";

/** A PKCE pair (S256): CIMD apps are public clients, so the provider requires PKCE. */
async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

async function authorizeUrl(clientId: string, redirectUri: string, challenge?: string): Promise<string> {
  const url = new URL(`${ORIGIN}/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "mcp",
    state: "st",
    code_challenge: challenge ?? (await pkce()).challenge,
    code_challenge_method: "S256",
  }).toString();
  return url.href;
}

function helpers(testEnv: RemoteEnv = env) {
  return getOAuthApi(oauthOptions(testEnv), testEnv);
}

async function parsedRequest(clientId: string, redirectUri: string, challenge?: string, testEnv: RemoteEnv = env): Promise<AuthRequest> {
  return helpers(testEnv).parseAuthRequest(new Request(await authorizeUrl(clientId, redirectUri, challenge)));
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

/**
 * cimd.example counts as a host of an accepted app only through EXTRA_REDIRECT_HOSTS, so with
 * this env (and a provider built for it) its documents get the provider's last-good copy.
 */
const KNOWN_HOST_ENV = { ...env, EXTRA_REDIRECT_HOSTS: "cimd.example" } as RemoteEnv;
const knownHostProvider = new OAuthProvider<RemoteEnv>(oauthOptions(KNOWN_HOST_ENV));
const viaKnownHost = (request: Request) => knownHostProvider.fetch(request, KNOWN_HOST_ENV, ctx);
const viaWorker = (request: Request) => SELF.fetch(request);

/** A document no other test fetched: valid until fail(status), then answering that status. */
function switchable(): { clientId: string; fail: (status: number) => Promise<void> } {
  const id = crypto.randomUUID();
  return {
    clientId: `${CIMD}/switch/${id}.json`,
    fail: async (status) => {
      const response = await fetch(`${CIMD}/__fail/${status}/${id}`);
      expect(response.status).toBe(200);
    },
  };
}

async function keyCount(prefix: string): Promise<number> {
  return (await env.OAUTH_KV.list({ prefix })).keys.length;
}

/** Signs reader@summit-roofing.example in for a CIMD client (code, then the token endpoint, no secret). */
async function signIn(clientId: string, testEnv: RemoteEnv, fetcher: (request: Request) => Promise<Response>) {
  const { verifier, challenge } = await pkce();
  const { redirectTo } = await helpers(testEnv).completeAuthorization({
    request: await parsedRequest(clientId, CLAUDE, challenge, testEnv),
    userId: "reader@summit-roofing.example",
    metadata: {},
    scope: ["mcp"],
    props: { email: "reader@summit-roofing.example", name: null },
  });
  const response = await fetcher(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(redirectTo).searchParams.get("code") ?? "",
        redirect_uri: CLAUDE,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string };
}

function refresh(clientId: string, refreshToken: string, fetcher: (request: Request) => Promise<Response>) {
  return fetcher(
    new Request(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }).toString(),
    }),
  );
}

const base64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** An RFC 7523 client assertion for a CIMD client, signed ES256 with the given key. */
async function clientAssertion(clientId: string, key: CryptoKey): Promise<string> {
  const encode = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: "ES256", kid: "invented-app-key", typ: "JWT" })}.${encode({
    iss: clientId,
    sub: clientId,
    aud: `${ORIGIN}/token`,
    iat: now,
    exp: now + 300,
    jti: crypto.randomUUID(),
  })}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

/** The "name=value" part of a Set-Cookie header the provider's helpers returned. */
function cookieFrom(headers: Headers, prefix: string): string {
  const all = headers.getSetCookie?.() ?? [headers.get("Set-Cookie") ?? ""];
  const found = all.find((cookie) => cookie.startsWith(prefix));
  if (!found) throw new Error(`no ${prefix} cookie`);
  return found.split(";")[0]!;
}

/** A page, never a redirect, and no consent or sign-in started (no cookie). */
async function expectPage(response: Response, status: number): Promise<string> {
  expect(response.status).toBe(status);
  expect(response.headers.get("Location")).toBeNull();
  expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(response.headers.get("Content-Type")).toContain("text/html");
  return response.text();
}

async function postConsent(request: AuthRequest, decision: "approve" | "deny"): Promise<Response> {
  const consent = await helpers().beginConsent(request);
  return SELF.fetch(`${ORIGIN}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") },
    body: new URLSearchParams({ handle: consent.handle, decision }).toString(),
    redirect: "manual",
  });
}

describe("CIMD in the authorization server metadata", () => {
  it("says CIMD is supported, keeps dynamic registration and offers public clients", async () => {
    const response = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBe(`${ORIGIN}/register`);
    // Claude picks CIMD only when "none" is offered too (its connector documentation). CIMD also makes
    // the provider offer private_key_jwt (for CIMD apps only; POST /register does not accept it).
    expect(body.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic", "client_secret_post", "none", "private_key_jwt"]);
    expect(body.token_endpoint_auth_signing_alg_values_supported).toEqual(["RS256", "ES256"]);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.authorization_response_iss_parameter_supported).toBe(true);
  });
});

describe("CIMD at /authorize", () => {
  it("shows the consent page with the document's host as the verified identity, not the name", async () => {
    const response = await SELF.fetch(await authorizeUrl(`${CIMD}/allowed.json`, CLAUDE), { redirect: "manual" });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Allow Claude (cimd.example) to use the Roofing Ops MCP?");
    expect(body).toContain("Verified app address: <strong>cimd.example</strong>");
    expect(body).toContain("Access will be sent to <strong>claude.ai</strong>");
    expect(body).not.toContain("not verified");
  });

  it("shows the loopback warning, which the verified address does not lift, for an app on the computer", async () => {
    const response = await SELF.fetch(await authorizeUrl(`${CIMD}/loopback.json`, "http://127.0.0.1:53682/callback"), { redirect: "manual" });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Verified app address: <strong>cimd.example</strong>");
    expect(body).toContain("an app on your computer");
    expect(body).toContain("any app on your computer can present this address");
  });

  it("refuses a document whose redirect is not on the allowlist, with a page and no consent", async () => {
    const response = await SELF.fetch(await authorizeUrl(`${CIMD}/disallowed.json`, EVIL), { redirect: "manual" });
    const body = await expectPage(response, 400);
    expect(body).toContain("https://evil.example");
    expect(body).toContain(COMPANY.adminContact);
  });

  it("checks the redirect each request uses: an allowed one of the document passes, a disallowed one is refused", async () => {
    const allowed = await SELF.fetch(await authorizeUrl(`${CIMD}/mixed.json`, CLAUDE), { redirect: "manual" });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toContain("Verified app address: <strong>cimd.example</strong>");
    const refused = await SELF.fetch(await authorizeUrl(`${CIMD}/mixed.json`, EVIL), { redirect: "manual" });
    expect(await expectPage(refused, 400)).toContain("https://evil.example");
  });

  it("refuses with a page when the document cannot be fetched or validated and no copy is kept, never trusting the name", async () => {
    for (const path of ["/down.json", "/forbidden.json", "/not-json.json", "/redirects.json", "/other-client-id.json", "/gone.json"]) {
      const response = await SELF.fetch(await authorizeUrl(`${CIMD}${path}`, CLAUDE), { redirect: "manual" });
      const body = await expectPage(response, 400);
      expect(body, path).toContain("This app could not be verified");
      expect(body, path).toContain("<strong>https://cimd.example</strong>");
      expect(body, path).not.toContain(path);
      expect(body, path).not.toContain("Allow");
      expect(body, path).not.toContain("Claude");
    }
  });

  it("does not follow an error redirect for a document whose redirect is not allowed (no PKCE)", async () => {
    const url = new URL(await authorizeUrl(`${CIMD}/disallowed.json`, EVIL));
    url.searchParams.delete("code_challenge");
    url.searchParams.delete("code_challenge_method");
    const response = await SELF.fetch(url.href, { redirect: "manual" });
    expect(await expectPage(response, 400)).toContain("https://evil.example");
  });

  it("refuses Allow and Cancel on the consent form for a disallowed redirect of a document", async () => {
    for (const decision of ["approve", "deny"] as const) {
      const response = await postConsent(await parsedRequest(`${CIMD}/disallowed.json`, EVIL), decision);
      expect(response.status, decision).toBe(400);
      expect(response.headers.get("Location"), decision).toBeNull();
      expect(await response.text(), decision).toContain("https://evil.example");
    }
  });

  it("sends Allow on to Cloudflare Access and Cancel back to the allowed redirect", async () => {
    const allow = await postConsent(await parsedRequest(`${CIMD}/allowed.json`, CLAUDE), "approve");
    expect(allow.status).toBe(302);
    expect(new URL(allow.headers.get("Location")!).origin).toBe(new URL(env.ACCESS_ISSUER).origin);
    const cancel = await postConsent(await parsedRequest(`${CIMD}/allowed.json`, CLAUDE), "deny");
    expect(cancel.status).toBe(302);
    expect(cancel.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=access_denied/);
  });

  it("shows the consent page again to a browser that approved the app before (its client_id is shared by every user)", async () => {
    const consent = await helpers().beginConsent(await parsedRequest(`${CIMD}/allowed.json`, CLAUDE));
    const approved = await helpers().approveConsent(
      new Request(`${ORIGIN}/authorize`, { headers: { Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") } }),
      consent.handle,
      { remember: { secret: env.CONSENT_SECRET } },
    );
    const remembered = cookieFrom(approved.headers, "__Host-oauth-approvals");
    const response = await SELF.fetch(await authorizeUrl(`${CIMD}/allowed.json`, CLAUDE), { headers: { Cookie: remembered }, redirect: "manual" });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Verified app address: <strong>cimd.example</strong>");
  });

  it("still skips the page for a registered app the browser approved before", async () => {
    const client = await helpers().createClient({
      redirectUris: [CLAUDE],
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      clientName: "Registered app",
    });
    const consent = await helpers().beginConsent(await parsedRequest(client.clientId, CLAUDE));
    const approved = await helpers().approveConsent(
      new Request(`${ORIGIN}/authorize`, { headers: { Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") } }),
      consent.handle,
      { remember: { secret: env.CONSENT_SECRET } },
    );
    const remembered = cookieFrom(approved.headers, "__Host-oauth-approvals");
    const response = await SELF.fetch(await authorizeUrl(client.clientId, CLAUDE), { headers: { Cookie: remembered }, redirect: "manual" });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("Location")!).origin).toBe(new URL(env.ACCESS_ISSUER).origin);
  });
});

describe("the provider's last-good copy of a document", () => {
  it("writes no copy to KV for a document on a host the server does not accept, refused or not", async () => {
    const before = await keyCount("cimd:v2:");
    const refused = await SELF.fetch(await authorizeUrl(`${CIMD}/evil/${crypto.randomUUID()}.json`, EVIL), { redirect: "manual" });
    expect(refused.status).toBe(400);
    const consent = await SELF.fetch(await authorizeUrl(switchable().clientId, CLAUDE), { redirect: "manual" });
    expect(consent.status).toBe(200);
    expect(await keyCount("cimd:v2:")).toBe(before);
  });

  it("refuses a document on another host as soon as its host fails, even after a good fetch", async () => {
    const document = switchable();
    await helpers().lookupClient(document.clientId);
    await document.fail(503);
    const response = await SELF.fetch(await authorizeUrl(document.clientId, CLAUDE), { redirect: "manual" });
    expect(await expectPage(response, 400)).toContain("This app could not be verified");
  });

  for (const status of [503, 404]) {
    it(`keeps a known host's app signing in from the copy while its host answers ${status}`, async () => {
      const before = await keyCount("cimd:v2:");
      const document = switchable();
      await helpers(KNOWN_HOST_ENV).lookupClient(document.clientId);
      expect(await keyCount("cimd:v2:")).toBe(before + 1);
      await document.fail(status);
      const response = await viaKnownHost(new Request(await authorizeUrl(document.clientId, CLAUDE)));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Verified app address: <strong>cimd.example</strong>");
    });
  }

  for (const status of [403, 410]) {
    it(`refuses a known host's app when its host answers ${status}, copy or not`, async () => {
      const document = switchable();
      await helpers(KNOWN_HOST_ENV).lookupClient(document.clientId);
      await document.fail(status);
      const response = await viaKnownHost(new Request(await authorizeUrl(document.clientId, CLAUDE)));
      expect(await expectPage(response, 400)).toContain("This app could not be verified");
    });
  }
});

describe("a document that fails after consent or after sign-in", () => {
  async function callbackFor(document: { clientId: string }, nonce: string) {
    const upstream = await helpers().beginUpstream(await parsedRequest(document.clientId, CLAUDE), { data: { verifier: "v", nonce } });
    const url = new URL(`${ORIGIN}/callback`);
    // The invented Access issuer answers with an ID token whose nonce is the code.
    url.search = new URLSearchParams({ code: nonce, state: upstream.state }).toString();
    return () => SELF.fetch(url.href, { headers: { Cookie: cookieFrom(upstream.headers, "__Host-oauth-upstream") }, redirect: "manual" });
  }

  it("finishes /callback for a CIMD app: a code and iss go back to its allowed redirect", async () => {
    const send = await callbackFor(switchable(), `nonce-${crypto.randomUUID()}`);
    const response = await send();
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("Location")!);
    expect(`${location.origin}${location.pathname}`).toBe(CLAUDE);
    expect(location.searchParams.get("code")).toBeTruthy();
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
  });

  it("refuses at /callback when the document fails after the person signed in: a page, no code, no grant", async () => {
    const document = switchable();
    const send = await callbackFor(document, `nonce-${crypto.randomUUID()}`);
    await document.fail(403);
    const grantsBefore = await keyCount("grant:reader%40summit-roofing.example:");
    const response = await send();
    const body = await expectPage(response, 400);
    expect(body).toContain("This app could not be verified");
    expect(await keyCount("grant:reader%40summit-roofing.example:")).toBe(grantsBefore);
  });

  it("fails a refresh with invalid_client when the document is refused, and keeps one going from a known host's copy", async () => {
    const refused = switchable();
    const tokens = await signIn(refused.clientId, env, viaWorker);
    await refused.fail(403);
    const failed = await refresh(refused.clientId, tokens.refresh_token, viaWorker);
    expect(failed.status).toBe(401);
    expect(((await failed.json()) as { error: string }).error).toBe("invalid_client");

    const outage = switchable();
    const known = await signIn(outage.clientId, KNOWN_HOST_ENV, viaKnownHost);
    await outage.fail(503);
    expect((await refresh(outage.clientId, known.refresh_token, viaKnownHost)).status).toBe(200);
  });
});

describe("a CIMD app that authenticates with private_key_jwt, like ChatGPT's document", () => {
  async function codeFor(clientId: string) {
    const { verifier, challenge } = await pkce();
    const { redirectTo } = await helpers().completeAuthorization({
      request: await parsedRequest(clientId, CLAUDE, challenge),
      userId: "reader@summit-roofing.example",
      metadata: {},
      scope: ["mcp"],
      props: { email: "reader@summit-roofing.example", name: null },
    });
    return { code: new URL(redirectTo).searchParams.get("code") ?? "", verifier };
  }

  function exchange(clientId: string, code: string, verifier: string, assertion: string) {
    return SELF.fetch(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLAUDE,
        client_id: clientId,
        code_verifier: verifier,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
      }).toString(),
    });
  }

  it("exchanges the code with a signed client assertion, and refuses one signed by another key", async () => {
    const clientId = `${CIMD}/private-key-jwt.json`;
    const appKey = await crypto.subtle.importKey("jwk", JSON.parse(env.TEST_CIMD_SIGNING_JWK) as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const otherKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"])) as CryptoKeyPair;

    const forged = await codeFor(clientId);
    const refused = await exchange(clientId, forged.code, forged.verifier, await clientAssertion(clientId, otherKey.privateKey));
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_client");

    const signed = await codeFor(clientId);
    const accepted = await exchange(clientId, signed.code, signed.verifier, await clientAssertion(clientId, appKey));
    expect(accepted.status).toBe(200);
    expect(((await accepted.json()) as { access_token?: string }).access_token).toBeTruthy();
  });
});

describe("a CIMD app signs in and refreshes; registered apps still work", () => {
  it("exchanges the code without a secret, calls /mcp with the token, and refreshes it", async () => {
    const clientId = `${CIMD}/allowed.json`;
    const { verifier, challenge } = await pkce();
    const { redirectTo } = await helpers().completeAuthorization({
      request: await parsedRequest(clientId, CLAUDE, challenge),
      userId: "reader@summit-roofing.example",
      metadata: {},
      scope: ["mcp"],
      props: { email: "reader@summit-roofing.example", name: null },
    });
    const token = await SELF.fetch(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: new URL(redirectTo).searchParams.get("code") ?? "",
        redirect_uri: CLAUDE,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(token.status).toBe(200);
    const tokens = (await token.json()) as { access_token: string; refresh_token: string };

    const mcp = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("ops_connection_info");

    const refreshed = await SELF.fetch(`${ORIGIN}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId }).toString(),
    });
    expect(refreshed.status).toBe(200);
  });

  it("still registers an app with POST /register and shows its consent page as not verified", async () => {
    const registered = await SELF.fetch(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Registered app", redirect_uris: [CLAUDE] }),
    });
    expect(registered.status).toBe(201);
    const { client_id } = (await registered.json()) as { client_id: string };
    const response = await SELF.fetch(await authorizeUrl(client_id, CLAUDE), { redirect: "manual" });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain("Allow Registered app to use the Roofing Ops MCP?");
    expect(body).toContain("This app registered itself; its name is not verified.");
    expect(body).not.toContain("Verified app address");
  });
});
