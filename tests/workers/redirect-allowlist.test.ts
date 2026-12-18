import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OAuthProvider, getOAuthApi, type AuthRequest } from "@cloudflare/workers-oauth-provider";
import { oauthOptions } from "../../src/remote/worker.js";
import type { RemoteEnv } from "../../src/remote/env.js";
import { COMPANY } from "../../src/business/profile.js";

/**
 * Only known redirect hosts can get a token. Runs the deployed entry point (the real OAuth
 * provider and the sign-in handler) in the Workers runtime with the local KV. Clients that a test
 * creates with the provider's createClient() helper stand for clients already stored in OAUTH_KV:
 * that helper does not go through POST /register.
 */

const ORIGIN = new URL(env.PUBLIC_URL).origin;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const EVIL = "https://evil.example/cb";
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

async function clientCount(): Promise<number> {
  return (await env.OAUTH_KV.list({ prefix: "client:" })).keys.length;
}

function register(redirectUris: unknown, fetcher: (request: Request) => Promise<Response> = (request) => SELF.fetch(request)) {
  return fetcher(
    new Request(`${ORIGIN}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Test app", redirect_uris: redirectUris }),
    }),
  );
}

/** A client stored without POST /register, so the allowlist has not checked it yet. */
async function existingClient(redirectUris: string | string[], testEnv: RemoteEnv = env) {
  const helpers = getOAuthApi(oauthOptions(testEnv), testEnv);
  return helpers.createClient({
    redirectUris: Array.isArray(redirectUris) ? redirectUris : [redirectUris],
    tokenEndpointAuthMethod: "client_secret_basic",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    clientName: "Existing app",
  });
}

function authorizeUrl(clientId: string, redirectUri: string, extra: Record<string, string> = {}): string {
  const url = new URL(`${ORIGIN}/authorize`);
  url.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "mcp", state: "st", ...extra }).toString();
  return url.href;
}

async function parsedRequest(clientId: string, redirectUri: string): Promise<AuthRequest> {
  return getOAuthApi(oauthOptions(env), env).parseAuthRequest(new Request(authorizeUrl(clientId, redirectUri)));
}

/** The "name=value" part of a Set-Cookie header the provider's helpers returned. */
function cookieFrom(headers: Headers, prefix: string): string {
  const all = headers.getSetCookie?.() ?? [headers.get("Set-Cookie") ?? ""];
  const found = all.find((cookie) => cookie.startsWith(prefix));
  if (!found) throw new Error(`no ${prefix} cookie`);
  return found.split(";")[0]!;
}

async function expectRefusalPage(response: Response, label: string) {
  expect(response.status).toBe(400);
  expect(response.headers.get("Location")).toBeNull();
  expect(response.headers.get("Content-Type")).toContain("text/html");
  const body = await response.text();
  expect(body).toContain(label);
  expect(body).toContain(COMPANY.adminContact);
  return body;
}

describe("redirect allowlist at POST /register", () => {
  it("registers a client whose redirect is an allowed host, and stores it", async () => {
    const before = await clientCount();
    for (const uris of [[CLAUDE], ["https://chatgpt.com/connector_platform_oauth_redirect"], ["http://127.0.0.1/callback", "http://localhost/callback"]]) {
      const response = await register(uris);
      expect(response.status, JSON.stringify(uris)).toBe(201);
    }
    expect(await clientCount()).toBe(before + 3);
  });

  it("refuses every disallowed redirect with invalid_redirect_uri and stores nothing", async () => {
    const before = await clientCount();
    for (const uris of [
      [EVIL],
      ["https://claude.ai.evil.example/cb"],
      // Listed next to an allowed one, so the provider's own checks pass and this one decides.
      [CLAUDE, "http://claude.ai/cb"],
      [CLAUDE, "cursor://anysphere.cursor-mcp/oauth/callback"],
      [CLAUDE, EVIL],
    ]) {
      const response = await register(uris);
      expect(response.status, JSON.stringify(uris)).toBe(400);
      const body = (await response.json()) as { error: string; error_description: string };
      expect(body.error, JSON.stringify(uris)).toBe("invalid_redirect_uri");
      expect(body.error_description).toContain(COMPANY.adminContact);
    }
    expect(await clientCount()).toBe(before);
  });

  it("refuses the forms the provider itself refuses first (userinfo, remote http alone, a custom scheme alone)", async () => {
    const before = await clientCount();
    for (const uris of [["https://claude.ai@evil.example/cb"], ["http://claude.ai/cb"], ["cursor://anysphere.cursor-mcp/oauth/callback"]]) {
      const response = await register(uris);
      expect(response.status, JSON.stringify(uris)).toBe(400);
    }
    expect(await clientCount()).toBe(before);
  });

  it("allows a host added with EXTRA_REDIRECT_HOSTS, and only then", async () => {
    const withExtra = { ...env, EXTRA_REDIRECT_HOSTS: "app.example" } as RemoteEnv;
    const provider = new OAuthProvider<RemoteEnv>(oauthOptions(withExtra));
    const allowed = await register(["https://app.example/cb"], (request) => provider.fetch(request, withExtra, ctx));
    expect(allowed.status).toBe(201);
    const refused = await register(["https://app.example/cb"]);
    expect(refused.status).toBe(400);
  });
});

describe("redirect allowlist at /authorize and /callback", () => {
  it("shows the consent page for an allowed host and for loopback on any port", async () => {
    const claude = await existingClient(CLAUDE);
    const consent = await SELF.fetch(authorizeUrl(claude.clientId, CLAUDE));
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("claude.ai");

    const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";
    const chatgpt = await existingClient(CHATGPT);
    const chatgptConsent = await SELF.fetch(authorizeUrl(chatgpt.clientId, CHATGPT));
    expect(chatgptConsent.status).toBe(200);
    expect(await chatgptConsent.text()).toContain("chatgpt.com");

    const local = await existingClient("http://127.0.0.1/callback");
    const loopback = await SELF.fetch(authorizeUrl(local.clientId, "http://127.0.0.1:53682/callback"));
    expect(loopback.status).toBe(200);
    expect(await loopback.text()).toContain("an app on your computer");
  });

  it("refuses a stored client whose redirect is not allowed with a page, never a redirect, and starts no consent", async () => {
    const evil = await existingClient(EVIL);
    const response = await SELF.fetch(authorizeUrl(evil.clientId, EVIL), { redirect: "manual" });
    await expectRefusalPage(response, "https://evil.example");
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("refuses every disallowed form at /authorize with a page, never a redirect", async () => {
    // The allowlist refuses the first two (its page names the administrator). The provider's parseAuthRequest
    // refuses remote http and custom schemes before it (its own 400 page). A client listing userinfo
    // cannot even be stored, so that form never reaches /authorize.
    for (const { uri, byAllowlist } of [
      { uri: "https://claude.ai.evil.example/cb", byAllowlist: true },
      { uri: EVIL, byAllowlist: true },
      { uri: "http://claude.ai/cb", byAllowlist: false },
      { uri: "cursor://anysphere.cursor-mcp/oauth/callback", byAllowlist: false },
    ]) {
      const client = await existingClient([CLAUDE, uri]);
      const response = await SELF.fetch(authorizeUrl(client.clientId, uri), { redirect: "manual" });
      expect(response.status, uri).toBe(400);
      expect(response.headers.get("Location"), uri).toBeNull();
      expect(response.headers.get("Set-Cookie"), uri).toBeNull();
      expect((await response.text()).includes(COMPANY.adminContact), uri).toBe(byAllowlist);
    }
    await expect(existingClient("https://claude.ai@evil.example/cb")).rejects.toThrow();
  });

  it("refuses before a remembered consent can skip the page", async () => {
    const evil = await existingClient(EVIL);
    const helpers = getOAuthApi(oauthOptions(env), env);
    const consent = await helpers.beginConsent(await parsedRequest(evil.clientId, EVIL));
    const approved = await helpers.approveConsent(
      new Request(`${ORIGIN}/authorize`, { headers: { Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") } }),
      consent.handle,
      { remember: { secret: env.CONSENT_SECRET } },
    );
    const remembered = cookieFrom(approved.headers, "__Host-oauth-approvals");
    const response = await SELF.fetch(authorizeUrl(evil.clientId, EVIL), { headers: { Cookie: remembered }, redirect: "manual" });
    await expectRefusalPage(response, "https://evil.example");
  });

  it("does not follow an error redirect to a disallowed host (a bad request from that client)", async () => {
    const evil = await existingClient(EVIL);
    const response = await SELF.fetch(authorizeUrl(evil.clientId, EVIL, { response_type: "token" }), { redirect: "manual" });
    await expectRefusalPage(response, "https://evil.example");
  });

  it("still follows an error redirect to an allowed host", async () => {
    const claude = await existingClient(CLAUDE);
    const response = await SELF.fetch(authorizeUrl(claude.clientId, CLAUDE, { response_type: "token" }), { redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=/);
  });

  for (const decision of ["approve", "deny"]) {
    it(`refuses ${decision} on the consent form for a disallowed host, with a page`, async () => {
      const evil = await existingClient(EVIL);
      const consent = await getOAuthApi(oauthOptions(env), env).beginConsent(await parsedRequest(evil.clientId, EVIL));
      const response = await SELF.fetch(`${ORIGIN}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") },
        body: new URLSearchParams({ handle: consent.handle, decision }).toString(),
        redirect: "manual",
      });
      await expectRefusalPage(response, "https://evil.example");
      expect(response.headers.get("Set-Cookie") ?? "").not.toContain("approvals");
    });
  }

  it("still redirects Allow to Cloudflare Access and Cancel back to an allowed host", async () => {
    const claude = await existingClient(CLAUDE);
    const helpers = getOAuthApi(oauthOptions(env), env);
    const post = async (decision: string) => {
      const consent = await helpers.beginConsent(await parsedRequest(claude.clientId, CLAUDE));
      return SELF.fetch(`${ORIGIN}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieFrom(consent.headers, "__Host-oauth-consent") },
        body: new URLSearchParams({ handle: consent.handle, decision }).toString(),
        redirect: "manual",
      });
    };
    const allow = await post("approve");
    expect(allow.status).toBe(302);
    expect(new URL(allow.headers.get("Location")!).origin).toBe(new URL(env.ACCESS_ISSUER).origin);
    const cancel = await post("deny");
    expect(cancel.status).toBe(302);
    expect(cancel.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=access_denied/);
  });

  for (const query of [{ code: "access-code" }, { error: "access_denied" }] as Record<string, string>[]) {
    it(`refuses at /callback (${Object.keys(query)[0]}) a sign-in begun for a disallowed host, before Access is called`, async () => {
      const evil = await existingClient(EVIL);
      const upstream = await getOAuthApi(oauthOptions(env), env).beginUpstream(await parsedRequest(evil.clientId, EVIL), {
        data: { verifier: "v", nonce: "n" },
      });
      const url = new URL(`${ORIGIN}/callback`);
      url.search = new URLSearchParams({ ...query, state: upstream.state }).toString();
      const response = await SELF.fetch(url.href, { headers: { Cookie: cookieFrom(upstream.headers, "__Host-oauth-upstream") }, redirect: "manual" });
      await expectRefusalPage(response, "https://evil.example");
    });
  }

  it("still sends a /callback error back to an allowed host", async () => {
    const claude = await existingClient(CLAUDE);
    const upstream = await getOAuthApi(oauthOptions(env), env).beginUpstream(await parsedRequest(claude.clientId, CLAUDE), {
      data: { verifier: "v", nonce: "n" },
    });
    const url = new URL(`${ORIGIN}/callback`);
    url.search = new URLSearchParams({ error: "access_denied", state: upstream.state }).toString();
    const response = await SELF.fetch(url.href, { headers: { Cookie: cookieFrom(upstream.headers, "__Host-oauth-upstream") }, redirect: "manual" });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(/^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?error=access_denied/);
  });

  it("lets EXTRA_REDIRECT_HOSTS open the consent page for an added host", async () => {
    const withExtra = { ...env, EXTRA_REDIRECT_HOSTS: "app.example" } as RemoteEnv;
    const provider = new OAuthProvider<RemoteEnv>(oauthOptions(withExtra));
    const app = await existingClient("https://app.example/cb", withExtra);
    const consent = await provider.fetch(new Request(authorizeUrl(app.clientId, "https://app.example/cb")), withExtra, ctx);
    expect(consent.status).toBe(200);
    const without = await SELF.fetch(authorizeUrl(app.clientId, "https://app.example/cb"), { redirect: "manual" });
    await expectRefusalPage(without, "https://app.example");
  });
});
