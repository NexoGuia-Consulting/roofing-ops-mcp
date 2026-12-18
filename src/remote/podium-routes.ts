import { PodiumClient } from "../podium/client.js";
import { d1DraftStore } from "../podium/draft-store.js";
import { PodiumApiError, safePodiumErrorMessage } from "../podium/errors.js";
import { DEFAULT_PODIUM_SCOPES } from "../podium/scopes.js";
import {
  PodiumTokenManager, PodiumTokenStore, expiryFrom, requestToken,
  type KvLike, type PodiumOAuthSettings,
} from "../podium/tokens.js";
import { draftLog, podiumAuditor, recentWriteLookup, recordEvent, type AuditStore } from "./audit.js";
import { escape, page } from "./html.js";
import { discover, randomToken, s256, verifyIdToken } from "./oidc.js";
import { parseRoles, roleFor } from "./roles.js";
import { COMPANY } from "../business/profile.js";

/**
 * Company Podium connection (done once by a Podium admin):
 *   GET /podium/connect   -> Cloudflare Access sign-in (reuses the registered /callback)
 *   GET /callback?state=podium.*  -> verify the admin, then redirect to Podium's consent page
 *   GET /podium/callback  -> exchange the code, store tokens encrypted in KV, audit the event
 */

/** Requested at /podium/connect unless PODIUM_SCOPES says otherwise. */
export { DEFAULT_PODIUM_SCOPES };

export function podiumScopes(env: Partial<PodiumEnv>): string[] {
  return (env.PODIUM_SCOPES?.trim() || DEFAULT_PODIUM_SCOPES).split(/\s+/).filter(Boolean);
}

const PODIUM_AUTHORIZE = "https://api.podium.com/oauth/authorize";
const LOGIN_PREFIX = "podium.";
const STATE_TTL_SECONDS = 600;
const LOGIN_COOKIE = "__Host-podium_login";
const CONSENT_COOKIE = "__Host-podium_state";

export interface PodiumEnv {
  OAUTH_KV: KvLike;
  AUDIT_DB: AuditStore;
  PUBLIC_URL: string;
  ACCESS_ISSUER: string;
  ACCESS_CLIENT_ID: string;
  ACCESS_CLIENT_SECRET: string;
  USER_ROLES: string;
  PODIUM_CLIENT_ID?: string;
  PODIUM_CLIENT_SECRET?: string;
  PODIUM_TOKEN_KEY?: string;
  PODIUM_ADMINS?: string;
  PODIUM_API_VERSION?: string;
  PODIUM_SCOPES?: string;
  JOBNIMBUS_TIMEOUT_MS?: string;
}

export function podiumConfigured(env: Partial<PodiumEnv>): boolean {
  return Boolean(env.PODIUM_CLIENT_ID?.trim() && env.PODIUM_CLIENT_SECRET?.trim() && env.PODIUM_TOKEN_KEY?.trim());
}

function oauthSettings(env: PodiumEnv): PodiumOAuthSettings {
  return {
    clientId: env.PODIUM_CLIENT_ID!.trim(),
    clientSecret: env.PODIUM_CLIENT_SECRET!.trim(),
    redirectUri: `${new URL(env.PUBLIC_URL).origin}/podium/callback`,
    timeoutMs: Number(env.JOBNIMBUS_TIMEOUT_MS) || 10_000,
  };
}

/** Builds the Podium client for one MCP request, or undefined when Podium is not configured. */
export function createPodiumClient(
  env: Partial<PodiumEnv>,
  email: string,
  fetchImplementation: typeof fetch,
): PodiumClient | undefined {
  if (!podiumConfigured(env) || !env.OAUTH_KV || !env.AUDIT_DB || !env.PUBLIC_URL) return undefined;
  const full = env as PodiumEnv;
  const settings = oauthSettings(full);
  const store = new PodiumTokenStore(full.OAUTH_KV, full.PODIUM_TOKEN_KEY!);
  return new PodiumClient({
    tokens: new PodiumTokenManager(store, settings, fetchImplementation),
    store,
    fetchImplementation,
    timeoutMs: settings.timeoutMs,
    maxResponseBytes: 1_048_576,
    apiVersion: full.PODIUM_API_VERSION?.trim() || undefined,
    audit: podiumAuditor(full.AUDIT_DB, email),
    findRecentWrite: recentWriteLookup(full.AUDIT_DB),
    // Drafts are bound to the verified email of this request, never to tool input.
    drafts: d1DraftStore(full.AUDIT_DB, full.PODIUM_TOKEN_KEY!, email),
    draftLog: draftLog(full.AUDIT_DB, email),
    actorEmail: email,
    scopes: podiumScopes(full),
  });
}

export function isPodiumAccessState(state: string | null): boolean {
  return Boolean(state?.startsWith(LOGIN_PREFIX));
}

function admins(env: PodiumEnv): Set<string> {
  return new Set((env.PODIUM_ADMINS ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
}

function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function redirect(location: string, setCookie?: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(null, { status: 302, headers });
}

const notConfigured = () =>
  page("Podium is not configured", "<p>The Podium app credentials are not set on this server yet. Ask the administrator.</p>", 503);

/** Handles /podium/connect, /podium/callback and the Access /callback for Podium admin sign-in. */
export async function handlePodiumRoute(
  request: Request,
  env: PodiumEnv,
  fetchImplementation: typeof fetch = (input, init) => fetch(input, init),
): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method !== "GET") return null;

  // Step 1: sign the admin in with Cloudflare Access.
  if (url.pathname === "/podium/connect") {
    if (!podiumConfigured(env)) return notConfigured();
    const oidc = await discover(env.ACCESS_ISSUER);
    const state = `${LOGIN_PREFIX}${randomToken()}`;
    const login = { verifier: randomToken(), nonce: randomToken() };
    await env.OAUTH_KV.put(`podium:login:${state}`, JSON.stringify(login), { expirationTtl: STATE_TTL_SECONDS });
    const target = new URL(oidc.authorization_endpoint);
    target.search = new URLSearchParams({
      response_type: "code",
      client_id: env.ACCESS_CLIENT_ID,
      redirect_uri: new URL("/callback", request.url).href,
      scope: "openid email profile",
      state,
      nonce: login.nonce,
      code_challenge: await s256(login.verifier),
      code_challenge_method: "S256",
    }).toString();
    return redirect(target.href, cookie(LOGIN_COOKIE, state, STATE_TTL_SECONDS));
  }

  // Step 2: Access returned; verify the admin and send them to Podium.
  if (url.pathname === "/callback" && isPodiumAccessState(url.searchParams.get("state"))) {
    if (!podiumConfigured(env)) return notConfigured();
    const state = url.searchParams.get("state")!;
    const code = url.searchParams.get("code");
    const stored = await env.OAUTH_KV.get(`podium:login:${state}`);
    if (!stored || readCookie(request, LOGIN_COOKIE) !== state || !code) {
      return page("Could not continue", "<p>This Podium connection was not started in this browser or it expired. Open /podium/connect again.</p>", 400);
    }
    await env.OAUTH_KV.delete(`podium:login:${state}`);
    const login = JSON.parse(stored) as { verifier: string; nonce: string };
    const oidc = await discover(env.ACCESS_ISSUER);
    const tokenResponse = await fetchImplementation(oidc.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: new URL("/callback", request.url).href,
        client_id: env.ACCESS_CLIENT_ID,
        client_secret: env.ACCESS_CLIENT_SECRET,
        code_verifier: login.verifier,
      }),
    });
    if (!tokenResponse.ok) return page("Sign-in failed", "<p>Cloudflare Access rejected the sign-in. Open /podium/connect again.</p>", 502);
    const tokens = (await tokenResponse.json()) as { id_token?: string };
    if (!tokens.id_token) return page("Sign-in failed", "<p>Cloudflare Access did not return an identity.</p>", 502);
    const claims = await verifyIdToken(tokens.id_token, { issuer: oidc.issuer, audience: env.ACCESS_CLIENT_ID, nonce: login.nonce, jwksUri: oidc.jwks_uri });
    const email = claims.email?.trim().toLowerCase();
    if (!email || !roleFor(parseRoles(env.USER_ROLES), email) || !admins(env).has(email)) {
      return page("Not a Podium admin", `<p>The account <strong>${escape(email ?? "unknown")}</strong> is not allowed to connect Podium. Ask the administrator to add it to PODIUM_ADMINS.</p>`, 403);
    }
    const podiumState = randomToken();
    await env.OAUTH_KV.put(`podium:state:${podiumState}`, JSON.stringify({ email }), { expirationTtl: STATE_TTL_SECONDS });
    const settings = oauthSettings(env);
    const target = new URL(PODIUM_AUTHORIZE);
    target.search = new URLSearchParams({
      client_id: settings.clientId,
      redirect_uri: settings.redirectUri,
      scope: podiumScopes(env).join(" "),
      state: podiumState,
    }).toString();
    const response = redirect(target.href, cookie(CONSENT_COOKIE, podiumState, STATE_TTL_SECONDS));
    response.headers.append("Set-Cookie", cookie(LOGIN_COOKIE, "", 0));
    return response;
  }

  // Step 3: Podium returned with an authorization code.
  if (url.pathname === "/podium/callback") {
    if (!podiumConfigured(env)) return notConfigured();
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code");
    const stored = state ? await env.OAUTH_KV.get(`podium:state:${state}`) : null;
    if (!stored || readCookie(request, CONSENT_COOKIE) !== state) {
      return page("Could not continue", "<p>This Podium connection was not started in this browser or it expired. Open /podium/connect again.</p>", 400);
    }
    await env.OAUTH_KV.delete(`podium:state:${state}`);
    if (url.searchParams.get("error") || !code) {
      return page("Podium was not connected", "<p>Podium did not grant access. Open /podium/connect to try again.</p>", 400);
    }
    const { email } = JSON.parse(stored) as { email: string };
    const settings = oauthSettings(env);
    let tokens;
    try {
      tokens = await requestToken(settings, { grant_type: "authorization_code", code, redirect_uri: settings.redirectUri }, fetchImplementation);
    } catch (error) {
      const detail = error instanceof PodiumApiError ? safePodiumErrorMessage(error) : "Unknown error.";
      return page("Podium was not connected", `<p>Podium rejected the connection. ${escape(detail)}</p><p>Open /podium/connect to try again.</p>`, 502);
    }
    if (!tokens.refresh_token) {
      return page("Podium was not connected", "<p>Podium did not return a refresh token, so the connection could not be kept. Open /podium/connect to try again.</p>", 502);
    }
    const now = Date.now();
    await new PodiumTokenStore(env.OAUTH_KV, env.PODIUM_TOKEN_KEY!).save({
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      expires_at: expiryFrom(tokens, now),
      connected_by: email,
      connected_at: new Date(now).toISOString(),
    });
    await recordEvent(env.AUDIT_DB, email, "podium_connect").catch(() => undefined);
    const headers = new Headers({ "Set-Cookie": cookie(CONSENT_COOKIE, "", 0) });
    return page(
      "Podium connected",
      `<p>Podium is now connected to the ${escape(COMPANY.serverDisplayName)} for every authorized user (connected by <strong>${escape(email)}</strong>).</p><p>You can close this page. In your AI tool, ask it to run <code>ops_connection_info</code> to confirm.</p>`,
      200,
      headers,
    );
  }

  return null;
}
